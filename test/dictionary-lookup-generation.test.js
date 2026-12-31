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

import {describe, expect, test, vi} from 'vitest';
import {deferPromise} from '../ext/js/core/utilities.js';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {encodeRawTermContentSharedGlossaryBinary, RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME, RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME} from '../ext/js/dictionary/raw-term-content.js';

const encoder = new TextEncoder();
const row = {
    id: 1,
    dictionary: 'test',
    expression: 'old',
    reading: 'old',
    entryContentId: null,
    entryContentOffset: 10,
    entryContentLength: 20,
    entryContentDictName: 'raw',
    score: 1,
    sequence: 1,
};

/**
 * @param {string} value
 * @returns {Uint8Array}
 */
function content(value) {
    return encoder.encode(JSON.stringify({definitionTags: '', termTags: '', rules: '', glossary: [value]}));
}

/** @returns {{entered: import('core').DeferredPromiseDetails<void>, resume: import('core').DeferredPromiseDetails<void>}} */
function barrier() {
    return {entered: deferPromise(), resume: deferPromise()};
}

describe('database lookup generation ownership', () => {
    test.each(['ok', 'corrupt'])('does not cache or diagnose obsolete %s content after lower-level read completion', async (status) => {
        const database = new DictionaryDatabase();
        const gate = barrier();
        const read = vi.spyOn(database, '_readTermEntryContentBytesDetailed')
            .mockImplementationOnce(async () => {
                gate.entered.resolve();
                await gate.resume.promise;
                return status === 'ok' ? {status: 'ok', bytes: content('old')} : {status: 'corrupt', reason: 'obsolete corruption'};
            })
            .mockResolvedValue({status: 'ok', bytes: content('new')});
        const mark = vi.spyOn(Reflect.get(database, '_termRecordStore'), 'markDictionaryReimportRequired');
        const obsolete = database._deserializeTermRow(row);
        const settled = obsolete.then((value) => ({value, error: null}), (error) => ({value: null, error}));
        await gate.entered.promise;
        database._clearBulkImportRuntimeCaches();
        const current = await database._deserializeTermRow(row);
        expect(current.glossary).toEqual(['new']);
        gate.resume.resolve();
        const result = await settled;
        expect(result.error).toMatchObject({status: 'temporarilyUnavailable'});
        expect((await database._deserializeTermRow(row)).glossary).toEqual(['new']);
        expect(read).toHaveBeenCalledTimes(2);
        expect(mark).not.toHaveBeenCalled();
    });

    test.each([false, true])('does not parse obsolete shared glossary bytes as corruption (compressed=%s)', async (compressed) => {
        const database = new DictionaryDatabase();
        const gate = barrier();
        const shared = encodeRawTermContentSharedGlossaryBinary('', '', '', 100, 3, encoder);
        const read = vi.spyOn(database, '_readTermEntryContentBytesDetailed').mockResolvedValue({status: 'ok', bytes: content('new')});
        read.mockResolvedValueOnce({status: 'ok', bytes: shared});
        if (compressed) {
            vi.spyOn(database, '_readCompressedSharedGlossarySlice').mockImplementationOnce(async () => {
                gate.entered.resolve();
                await gate.resume.promise;
                return encoder.encode('bad');
            });
        } else {
            read.mockImplementationOnce(async () => {
                gate.entered.resolve();
                await gate.resume.promise;
                return {status: 'ok', bytes: encoder.encode('bad')};
            });
        }
        const mark = vi.spyOn(Reflect.get(database, '_termRecordStore'), 'markDictionaryReimportRequired');
        const obsolete = database._deserializeTermRow({...row, entryContentDictName: compressed ? RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME : RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME});
        const settled = obsolete.then((value) => ({value, error: null}), (error) => ({value: null, error}));
        await gate.entered.promise;
        database._clearBulkImportRuntimeCaches();
        gate.resume.resolve();
        const result = await settled;
        expect(result.error).toBeInstanceOf(Error);
        expect(String(result.error)).toContain('temporarily unavailable');
        expect(mark).not.toHaveBeenCalled();
        expect((await database._deserializeTermRow(row)).glossary).toEqual(['new']);
    });

    test.each(['loading', 'records', 'warming', 'materialization'])('does not republish obsolete row IDs after %s', async (phase) => {
        const database = new DictionaryDatabase();
        const gate = barrier();
        /** @type {import('../ext/js/dictionary/term-record-opfs-store.js').TermRecord} */
        const record = {...row, entryContentOffset: -1, entryContentLength: 0};
        const contentStore = /** @type {import('../ext/js/dictionary/term-content-opfs-store.js').TermContentOpfsStore} */ (Reflect.get(database, '_termContentStore'));
        const recordStore = /** @type {import('../ext/js/dictionary/term-record-opfs-store.js').TermRecordOpfsStore} */ (Reflect.get(database, '_termRecordStore'));
        const load = vi.spyOn(contentStore, 'ensureLoadedForRead').mockResolvedValue();
        const getRecords = vi.spyOn(recordStore, 'getByIdsAsync').mockResolvedValue(new Map([[1, record]]));
        const warm = vi.spyOn(contentStore, 'warmSlices').mockResolvedValue();
        const deserialize = database._deserializeTermRow.bind(database);
        switch (phase) {
            case 'loading': {
                load.mockImplementationOnce(async () => {
                    gate.entered.resolve();
                    await gate.resume.promise;
                });

                break;
            }
            case 'records': {
                getRecords.mockImplementationOnce(async () => {
                    gate.entered.resolve();
                    await gate.resume.promise;
                    return new Map([[1, record]]);
                });

                break;
            }
            case 'warming': {
                warm.mockImplementationOnce(async () => {
                    gate.entered.resolve();
                    await gate.resume.promise;
                });

                break;
            }
            default: {
                vi.spyOn(database, '_deserializeTermRow').mockImplementationOnce(async (value) => {
                    const result = await deserialize(value);
                    gate.entered.resolve();
                    await gate.resume.promise;
                    return result;
                });
            }
        }
        const obsolete = database._fetchTermRowsByIds([1]);
        const settled = obsolete.then((value) => ({value, error: null}), (error) => ({value: null, error}));
        await gate.entered.promise;
        database._clearBulkImportRuntimeCaches();
        getRecords.mockResolvedValue(new Map([[1, {...record, expression: 'new'}]]));
        expect((await database._fetchTermRowsByIds([1])).get(1)?.expression).toBe('new');
        gate.resume.resolve();
        const result = await settled;
        expect(result.error).toMatchObject({status: 'temporarilyUnavailable'});
        expect((await database._fetchTermRowsByIds([1])).get(1)?.expression).toBe('new');
    });
});


describe('parallel term hydration failure ownership', () => {
    test.each(['records', 'content', 'indexes', 'manifests'])('waits for outstanding %s before reporting a peer failure', async (pending) => {
        const database = new DictionaryDatabase();
        const gate = barrier();
        const failure = new Error('First read failed');
        const blocked = async () => {
            gate.entered.resolve();
            await gate.resume.promise;
            throw new Error('Late read failed');
        };
        const fail = async () => { throw failure; };
        const records = Reflect.get(database, '_termRecordStore');
        let request;
        if (pending === 'indexes') {
            vi.spyOn(records, 'ensureDictionariesLoaded').mockImplementationOnce(fail).mockImplementationOnce(blocked);
            void database._ensureDirectTermIndexesLoaded(['first']).catch(() => {});
            request = database._ensureDirectTermIndexesLoaded(['first', 'second']);
        } else if (pending === 'manifests') {
            const snapshot = {rootId: 'root', epoch: 1, logicalHighWater: 2};
            const db = {changes: () => 1n};
            const regions = [0, 1].map((logicalStart) => ({regionId: String(logicalStart), logicalStart, logicalLength: 1}));
            Reflect.set(database, '_db', db);
            Reflect.set(database, '_onlineContentParsedRootCache', {...snapshot, db, totalChanges: 1n, regions});
            vi.spyOn(database, '_loadOnlineContentRegionManifest').mockImplementationOnce(fail).mockImplementationOnce(blocked);
            request = database.getOnlineContentLayoutWindow(0, snapshot);
        } else {
            const contentStore = Reflect.get(database, '_termContentStore');
            vi.spyOn(contentStore, 'hasPendingOrReadyFileSnapshots').mockReturnValue(true);
            vi.spyOn(contentStore, 'ensureLoadedForRead').mockImplementation(pending === 'content' ? blocked : fail);
            vi.spyOn(records, 'getByIdsAsync').mockImplementation(pending === 'records' ? blocked : fail);
            request = database._fetchTermRowsByIds([1]);
        }
        let settled = false;
        const result = request.catch((error) => {
            settled = true;
            return error;
        });
        await gate.entered.promise;
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        const early = settled;
        gate.resume.resolve();
        expect(await result).toBe(failure);
        expect(early).toBe(false);
    });

    test.each([false, true].flatMap((invalidate) => ['error', 'undefined'].map((rejection) => ({invalidate, rejection}))))(
        'joins active workers and stops new groups after failure (invalidate=$invalidate, rejection=$rejection)',
        async ({invalidate, rejection}) => {
            const database = new DictionaryDatabase();
            const started = deferPromise();
            const failure = deferPromise();
            const peers = deferPromise();
            const expectedError = rejection === 'undefined' ? void 0 : new Error('controlled content read failure');
            const contentStore = Reflect.get(database, '_termContentStore');
            const recordStore = Reflect.get(database, '_termRecordStore');
            const records = new Map(Array.from({length: 10}, (_, index) => {
                const id = index + 1;
                return [id, {...row, id, expression: `term-${id}`, entryContentOffset: -1, entryContentLength: 0}];
            }));
            vi.spyOn(contentStore, 'ensureLoadedForRead').mockResolvedValue();
            vi.spyOn(contentStore, 'warmSlices').mockResolvedValue();
            vi.spyOn(recordStore, 'getByIdsAsync').mockResolvedValue(records);
            const deserialize = database._deserializeTermRow.bind(database);
            let active = 0;
            let entered = 0;
            const read = vi.spyOn(database, '_deserializeTermRow').mockImplementation(async (value) => {
                ++active;
                if (++entered === 8) { started.resolve(void 0); }
                try {
                    if (value.id === 1) {
                        await failure.promise;
                        throw expectedError;
                    }
                    await peers.promise;
                    return await deserialize(value);
                } finally {
                    --active;
                }
            });
            let settled = false;
            const request = database._fetchTermRowsByIds(records.keys()).then(
                (value) => { settled = true; return {value, error: null}; },
                (error) => { settled = true; return {value: null, error}; },
            );
            await started.promise;
            failure.resolve(void 0);
            // Flush the failure's microtasks while the other seven reads stay paused.
            await new Promise((resolve) => { setTimeout(resolve, 0); });
            const settledBeforePeers = settled;
            if (invalidate) { database._clearBulkImportRuntimeCaches(); }
            peers.resolve(void 0);
            const result = await request;
            // Join test-owned work even against the failing predecessor.
            await new Promise((resolve) => { setTimeout(resolve, 0); });
            expect(settledBeforePeers).toBe(false);
            expect(result.value).toBeNull();
            expect(result.error).toBe(expectedError);
            expect(active).toBe(0);
            expect(read).toHaveBeenCalledTimes(8);
            expect(Reflect.get(database, '_termRowCache').size).toBe(0);
            read.mockRestore();
            vi.spyOn(recordStore, 'getByIdsAsync').mockResolvedValue(new Map([...records].filter(([id]) => id === 2)));
            expect((await database._fetchTermRowsByIds([2])).get(2)?.expression).toBe('term-2');
        },
    );
});


describe('zero-term dictionary lookup state', () => {
    test('does not treat a metadata-only dictionary as a missing term-record shard', async () => {
        const database = new DictionaryDatabase();
        const db = {
            selectObjects: vi.fn(() => [{
                title: 'Web Frequency',
                summaryJson: JSON.stringify({counts: {terms: {total: 0}}}),
            }]),
        };
        Reflect.set(database, '_db', db);
        const recordStore = /** @type {import('../ext/js/dictionary/term-record-opfs-store.js').TermRecordOpfsStore} */ (Reflect.get(database, '_termRecordStore'));
        const load = vi.spyOn(recordStore, 'ensureDictionariesLoaded').mockResolvedValue();
        const generation = Reflect.get(database, '_directTermIndexGeneration');

        await database._ensureDirectTermIndexesLoaded(['Web Frequency']);

        expect(load).not.toHaveBeenCalled();
        expect(Reflect.get(database, '_directTermIndexLoadedDictionaryNames').has('Web Frequency')).toBe(true);
        expect(Reflect.get(database, '_directTermIndexGeneration')).toBe(generation);

        db.selectObjects.mockClear();
        await database._ensureDirectTermIndexesLoaded(['Web Frequency']);
        expect(db.selectObjects).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
    });

    test('retains fail-closed shard loading when summary term count is unavailable', async () => {
        const database = new DictionaryDatabase();
        const db = {
            selectObjects: vi.fn(() => [{title: 'Legacy', summaryJson: JSON.stringify({})}]),
        };
        Reflect.set(database, '_db', db);
        const recordStore = /** @type {import('../ext/js/dictionary/term-record-opfs-store.js').TermRecordOpfsStore} */ (Reflect.get(database, '_termRecordStore'));
        const load = vi.spyOn(recordStore, 'ensureDictionariesLoaded').mockResolvedValue();
        vi.spyOn(recordStore, 'isDictionaryAvailable').mockReturnValue(false);

        await database._ensureDirectTermIndexesLoaded(['Legacy']);

        expect(load).toHaveBeenCalledWith(['Legacy'], {repairMode: 'background'});
    });
});


describe.each(['indexes', 'rows'])('public lookup generation after %s', (phase) => {
    test.each(['exact', 'prefix', 'exact-pair', 'sequence'])('rejects obsolete %s results', async (kind) => {
        const database = new DictionaryDatabase();
        const gate = barrier();
        const recordStore = /** @type {import('../ext/js/dictionary/term-record-opfs-store.js').TermRecordOpfsStore} */ (Reflect.get(database, '_termRecordStore'));
        const db = /** @type {ReturnType<DictionaryDatabase['_requireDb']>} */ ({});
        vi.spyOn(database, '_requireDb').mockReturnValue(db);
        vi.spyOn(recordStore, 'isDictionaryAvailable').mockReturnValue(true);
        vi.spyOn(recordStore, 'findTermIdMatchesForDictionaries').mockReturnValue([{expression: [1], reading: []}]);
        vi.spyOn(recordStore, 'findTermPrefixIdMatchesForDictionaries').mockReturnValue([{expression: [{id: 1, exact: true}], reading: []}]);
        vi.spyOn(database, '_findDirectTermIds').mockReturnValue([1]);
        vi.spyOn(database, '_findDirectTermIdsBySequence').mockReturnValue([1]);
        const indexes = vi.spyOn(database, '_ensureDirectTermIndexesLoaded').mockResolvedValue();
        const rows = vi.spyOn(database, '_fetchTermRowsByIds').mockResolvedValue(new Map());
        if (phase === 'indexes') {
            indexes.mockImplementationOnce(async () => {
                gate.entered.resolve();
                await gate.resume.promise;
            });
        } else {
            rows.mockImplementationOnce(async () => {
                gate.entered.resolve();
                await gate.resume.promise;
                return new Map();
            });
        }
        const dictionaries = new Set(['test']);
        const request = kind === 'exact-pair' ?
database.findTermsExactBulk([{term: 'old', reading: 'old'}], dictionaries) :
            (kind === 'sequence' ?
database.findTermsBySequenceBulk([{dictionary: 'test', query: 1}]) :
                database.findTermsBulk(['old'], dictionaries, kind === 'exact' ? 'exact' : 'prefix'));
        const settled = request.then((value) => ({value, error: null}), (error) => ({value: null, error}));
        await gate.entered.promise;
        database._clearBulkImportRuntimeCaches();
        gate.resume.resolve();
        expect((await settled).error).toMatchObject({status: 'temporarilyUnavailable'});
    });
});

test('exact pair miss rejects when the selected generation changes during candidate selection', async () => {
    const database = new DictionaryDatabase();
    vi.spyOn(database, '_requireDb').mockReturnValue(/** @type {ReturnType<DictionaryDatabase['_requireDb']>} */ ({}));
    vi.spyOn(database, '_ensureDirectTermIndexesLoaded').mockResolvedValue();
    const findPairs = vi.spyOn(Reflect.get(database, '_termRecordStore'), 'findTermPairCandidates')
        .mockImplementation(() => {
            database._clearBulkImportRuntimeCaches();
            return new Map();
        });
    const hydrateRows = vi.spyOn(database, '_fetchTermRowsByIds');

    await expect(database.findTermsExactBulk([{term: 'absent', reading: 'あ'}], new Set(['test'])))
        .rejects.toMatchObject({status: 'temporarilyUnavailable'});

    expect(findPairs).toHaveBeenCalledOnce();
    expect(hydrateRows).not.toHaveBeenCalled();
});

test('sequence miss rejects when the selected generation changes during candidate selection', async () => {
    const database = new DictionaryDatabase();
    vi.spyOn(database, '_requireDb').mockReturnValue(/** @type {ReturnType<DictionaryDatabase['_requireDb']>} */ ({}));
    vi.spyOn(database, '_ensureDirectTermIndexesLoaded').mockResolvedValue();
    const findSequence = vi.spyOn(database, '_findDirectTermIdsBySequence').mockImplementation(() => {
        database._clearBulkImportRuntimeCaches();
        return [];
    });
    const hydrateRows = vi.spyOn(database, '_fetchTermRowsByIds');

    await expect(database.findTermsBySequenceBulk([{dictionary: 'test', query: 404}]))
        .rejects.toMatchObject({status: 'temporarilyUnavailable'});

    expect(findSequence).toHaveBeenCalledOnce();
    expect(hydrateRows).not.toHaveBeenCalled();
});
