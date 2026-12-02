/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {createRawTermContentCompactBlockDictName} from '../ext/js/dictionary/raw-term-content.js';
import {TermContentOpfsStore} from '../ext/js/dictionary/term-content-opfs-store.js';

const pageBytes = 64 * 1024;
const referenceBytes = 20;

/** @typedef {(offsets: number[], length: number) => (number[]|null)} PageKeys */
/** @typedef {Array<Array<[number, import('../ext/js/dictionary/term-record-opfs-store.js').TermRecord]>>} TermRecordGroups */

/**
 * @param {number[]} pageIndexes
 * @returns {Map<number, import('core').SafeAny>}
 */
function createRecords(pageIndexes) {
    return new Map(pageIndexes.map((pageIndex, index) => {
        const id = index + 1;
        return [id, {
            dictionary: 'JMdict',
            expression: `term-${id}`,
            reading: `reading-${id}`,
            expressionReverse: null,
            readingReverse: null,
            entryContentOffset: pageIndex * pageBytes + 100 + (index % 100) * referenceBytes,
            entryContentLength: 100,
            entryContentDictName: 'raw-block-v2:jmdict',
            score: id,
            sequence: id,
        }];
    }));
}

/**
 * @param {ReturnType<typeof createRecords>} records
 * @param {object} [options]
 * @param {PageKeys|null} [options.pageKeys]
 * @param {ReturnType<typeof vi.fn>} [options.warm]
 * @returns {{database: DictionaryDatabase, store: TermContentOpfsStore, view: import('core').SafeAny, warmSlices: ReturnType<typeof vi.fn>, getColdReferencePageKeys: ReturnType<typeof vi.fn>}}
 */
function createFetchHarness(records, {pageKeys = null, warm = vi.fn(async () => {})} = {}) {
    const database = new DictionaryDatabase();
    const store = new TermContentOpfsStore();
    Reflect.set(store, 'ensureLoadedForRead', vi.fn(async () => {}));
    Reflect.set(store, 'warmSlices', warm);
    const getColdReferencePageKeys = vi.fn((offsets, length) => (pageKeys === null ? null : pageKeys(offsets, length)));
    Reflect.set(store, 'getColdReferencePageKeys', getColdReferencePageKeys);
    Reflect.set(database, '_termContentStore', store);
    Reflect.set(database, '_termRecordStore', {
        getByIdsAsync: vi.fn(async () => records),
        getDictionaryHealth: vi.fn(() => ({status: 'healthy'})),
    });
    Reflect.set(database, '_getDictionaryNameForTermRecordStorage', (name) => name);
    Reflect.set(database, '_deserializeTermRow', vi.fn(async ({id, dictionary}) => ({id, dictionary})));
    const view = {dictionaryName: 'JMdict', isCurrent: () => true};
    return {database, store, view, warmSlices: warm, getColdReferencePageKeys};
}

describe('cold compact-reference page overlap', () => {
    test('schedules one existing group from each page first and preserves group contents', () => {
        const pages = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3];
        const records = createRecords(pages);
        /** @type {PageKeys} */
        const pageKeys = (offsets, length) => {
            expect(length).toBe(referenceBytes);
            return offsets.map((offset) => Math.floor(offset / pageBytes));
        };
        const {database, view} = createFetchHarness(records, {pageKeys});
        const groups = /** @type {TermRecordGroups} */ ([...records].map((entry) => [entry]));
        groups[0] = [groups[0][0], [24, {...groups[0][0][1]}]];
        const schedule = /** @type {(view: import('core').SafeAny, groups: import('core').SafeAny) => import('core').SafeAny} */ (
            Reflect.get(database, '_scheduleColdCompactReferenceGroups').bind(database)
        );

        const result = /** @type {TermRecordGroups} */ (schedule(view, groups));

        expect(result.slice(0, 4).map((group) => group.map(([id]) => id))).toEqual([[1, 24], [7], [11], [14]]);
        expect(result.slice(4)).toEqual([...groups.slice(1, 6), ...groups.slice(7, 10), ...groups.slice(11, 13), ...groups.slice(14)]);
    });

    test('qualifies by the measured compact codec, independent of dictionary title', () => {
        const records = createRecords([0, 0, 1, 1, 2, 2, 3, 3]);
        for (const record of records.values()) { record.entryContentDictName = createRawTermContentCompactBlockDictName('jmdict'); }
        /** @type {PageKeys} */
        const pageKeys = (offsets) => offsets.map((offset) => Math.floor(offset / pageBytes));
        const {database, view} = createFetchHarness(records, {pageKeys});
        view.dictionaryName = 'Jitendex';
        for (const record of records.values()) { record.dictionary = 'Jitendex'; }
        const schedule = /** @type {(view: import('core').SafeAny, groups: import('core').SafeAny) => import('core').SafeAny} */ (
            Reflect.get(database, '_scheduleColdCompactReferenceGroups').bind(database)
        );
        const groups = /** @type {TermRecordGroups} */ ([...records].map((entry) => [entry]));

        expect(schedule(view, groups)).not.toBeNull();
        for (const record of records.values()) { record.entryContentDictName = createRawTermContentCompactBlockDictName('another-preset'); }
        expect(schedule(view, groups)).toBeNull();
        for (const record of records.values()) { record.entryContentDictName = 'raw-block-v1:jmdict'; }
        expect(schedule(view, groups)).toBeNull();
    });

    test('falls back to warmSlices for stale views, mixed owners, and unavailable cold-page plans', async () => {
        const cases = [
            {route: true, current: false, mixedOwner: false},
            {route: true, current: true, mixedOwner: true},
            {route: false, current: true, mixedOwner: false},
        ];
        for (const {route, current, mixedOwner} of cases) {
            const records = createRecords([0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2]);
            if (mixedOwner) { records.get(12).dictionary = 'Other'; }
            /** @type {PageKeys} */
            const pageKeys = (offsets) => {
                if (!route) { return null; }
                return offsets.map((offset) => Math.floor(offset / pageBytes));
            };
            const {database, view, warmSlices, getColdReferencePageKeys} = createFetchHarness(records, {pageKeys});
            view.isCurrent = () => current;
            const fetchRows = /** @type {(ids: Iterable<number>, view: import('core').SafeAny) => Promise<Map<number, import('core').SafeAny>>} */ (
                Reflect.get(database, '_fetchTermRowsByIds').bind(database)
            );

            const rows = await fetchRows([...records.keys()], view);

            expect(rows.size).toBe(records.size);
            expect(warmSlices).toHaveBeenCalledOnce();
            expect(getColdReferencePageKeys).toHaveBeenCalledTimes(current && !mixedOwner ? 1 : 0);
        }
    });

    test('drains the admitted scalar workers after one row fails', async () => {
        const records = createRecords([0, 0, 1, 1, 2, 2, 3, 3, 0, 1, 2, 3]);
        /** @type {PageKeys} */
        const pageKeys = (offsets) => offsets.map((offset) => Math.floor(offset / pageBytes));
        const {database, view, warmSlices} = createFetchHarness(records, {pageKeys});
        /** @type {number[]} */
        const started = [];
        /** @type {number[]} */
        const settled = [];
        const injectedError = new Error('injected frame read failure');
        /** @type {() => void} */
        let releasePending = () => {};
        /** @type {Promise<void>} */
        const pending = new Promise((resolve) => { releasePending = () => resolve(); });
        Reflect.set(database, '_deserializeTermRow', vi.fn(async ({id}) => {
            started.push(id);
            if (id === 1) { throw injectedError; }
            await pending;
            settled.push(id);
            return {id};
        }));
        const fetchRows = /** @type {(ids: Iterable<number>, view: import('core').SafeAny) => Promise<Map<number, import('core').SafeAny>>} */ (
            Reflect.get(database, '_fetchTermRowsByIds').bind(database)
        );
        let finished = false;
        const fetch = fetchRows([...records.keys()], view).finally(() => { finished = true; });
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        expect(started.length).toBeLessThanOrEqual(8);
        expect(finished).toBe(false);
        expect(warmSlices).not.toHaveBeenCalled();
        releasePending();
        await expect(fetch).rejects.toBe(injectedError);
        expect(settled).toEqual(started.filter((id) => id !== 1));
        expect(started.length).toBeLessThanOrEqual(8);
    });

    test('page-key planning is read-free and rejects warm, pending, mixed, and out-of-range geometry', async () => {
        const store = new TermContentOpfsStore();
        const source = new Uint8Array(6 * pageBytes);
        const file = new File([source], 'content.bin');
        Reflect.set(store, '_committedRoot', null);
        Reflect.set(store, '_importSessionActive', false);
        Reflect.set(store, '_loadedForRead', true);
        Reflect.set(store, '_fileHandle', {});
        Reflect.set(store, '_segmentStates', [{index: 0, startOffset: 0, fileLength: file.size, readFile: file}]);
        Reflect.set(store, '_importReadOverlayChunks', []);
        Reflect.set(store, '_readPageCache', new Map());
        Reflect.set(store, '_readPageOperations', new Map());
        Reflect.set(store, '_readStateGeneration', 1);

        const accepted = [0, 0, 1, 1, 2, 2, 3, 3].map((page) => page * pageBytes + 100);
        expect(store.getColdReferencePageKeys(accepted, referenceBytes)).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
        expect(Reflect.get(store, '_readPageOperations').size).toBe(0);
        expect(Reflect.get(store, '_readPageCache').size).toBe(0);

        Reflect.get(store, '_readPageCache').set('0:1', new Uint8Array(pageBytes));
        expect(store.getColdReferencePageKeys(accepted, referenceBytes)).toBeNull();
        Reflect.get(store, '_readPageCache').clear();
        Reflect.get(store, '_readPageOperations').set('0:1', {generation: 1, promise: Promise.resolve(new Uint8Array(pageBytes))});
        expect(store.getColdReferencePageKeys(accepted, referenceBytes)).toBeNull();
        Reflect.get(store, '_readPageOperations').clear();
        expect(store.getColdReferencePageKeys([pageBytes - 8], referenceBytes)).toBeNull();
        expect(store.getColdReferencePageKeys([100, 120, 140, 160], referenceBytes)).toBeNull();
        expect(store.getColdReferencePageKeys([0, pageBytes, 2 * pageBytes, 3 * pageBytes, 4 * pageBytes], referenceBytes)).toBeNull();
    });
});
