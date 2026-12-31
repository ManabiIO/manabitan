/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {crc32, deflateRawSync} from 'node:zlib';
import {afterEach, describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {deferPromise} from '../ext/js/core/utilities.js';
import {createGenerationMediaIndex, DictionaryGenerationMediaStore, restrictGenerationMediaIndex} from '../ext/js/dictionary/dictionary-generation-media-store.js';

import {startSourceZipMediaPreparation} from '../ext/js/dictionary/source-zip-media-preparation.js';

const generation = 'f67e29e0-ea36-4d71-9cb8-55aa1916db07';
const retired = 'b255d1d4-2074-463c-a0d7-2a1edd656224';

/**
 * Minimal persistent OPFS stand-in. Each read takes a File snapshot.
 * @param {{onOpen?: () => Promise<void>, onWrite?: (position: number, data: Blob) => Promise<void>, onClose?: () => void, onAbort?: () => void, onRemove?: () => void, beforeRemove?: () => Promise<void>, onSnapshot?: () => void}} [hooks]
 * @returns {Map<string, File>}
 */
function stubOpfs(hooks = {}) {
    /** @type {Map<string, File>} */
    const files = new Map();
    let directoryExists = false;
    const directory = {
        /**
         * @param {string} name
         * @param {{create?: boolean}} [options]
         * @returns {Promise<{getFile: () => Promise<File>, createWritable: () => Promise<{write: (input: Blob|{position: number, data: Blob}) => Promise<void>, truncate: (size: number) => Promise<void>, close: () => Promise<void>, abort: () => Promise<void>}>}>}
         */
        async getFileHandle(name, {create = false} = {}) {
            if (!files.has(name)) {
                if (!create) { throw new DOMException('File not found', 'NotFoundError'); }
                files.set(name, new File([], name));
            }
            return {
                async getFile() {
                    const file = files.get(name);
                    if (typeof file === 'undefined') { throw new DOMException('File not found', 'NotFoundError'); }
                    hooks.onSnapshot?.();
                    return file;
                },
                async createWritable() {
                    await hooks.onOpen?.();
                    let buffer = new Blob();
                    return {
                        /** @param {Blob|{position: number, data: Blob}} input */
                        async write(input) {
                            const {position, data} = input instanceof Blob ? {position: 0, data: input} : input;
                            await hooks.onWrite?.(position, data);
                            buffer = new Blob([
                                buffer.slice(0, position),
                                new Uint8Array(Math.max(0, position - buffer.size)),
                                data,
                                buffer.slice(position + data.size),
                            ]);
                        },
                        async truncate(size) { buffer = buffer.slice(0, size); },
                        async close() {
                            files.set(name, new File([buffer], name));
                            hooks.onClose?.();
                        },
                        async abort() { hooks.onAbort?.(); },
                    };
                },
            };
        },
        /** @param {string} name */
        async removeEntry(name) {
            await hooks.beforeRemove?.();
            hooks.onRemove?.();
            if (!files.delete(name)) { throw new DOMException('File not found', 'NotFoundError'); }
        },
        async *entries() {
            for (const name of files.keys()) { yield [name, {kind: 'file'}]; }
        },
    };
    const root = {
        /**
         * @param {string} name
         * @param {{create?: boolean}} [options]
         * @returns {Promise<typeof directory>}
         */
        async getDirectoryHandle(name, {create = false} = {}) {
            if (name !== 'manabitan-dictionary-media-v1' || (!directoryExists && !create)) {
                throw new DOMException('Directory not found', 'NotFoundError');
            }
            directoryExists = true;
            return directory;
        },
        async removeEntry() {
            await hooks.beforeRemove?.();
            files.clear();
            directoryExists = false;
        },
    };
    vi.stubGlobal('navigator', {storage: {async getDirectory() { return root; }}});
    return files;
}

function createPack() {
    const inline = Uint8Array.of(3, 4, 5, 6);
    const decoded = new TextEncoder().encode('image bytes');
    const deflated = new Uint8Array(deflateRawSync(decoded));
    const blob = new Blob([inline, deflated]);
    const records = [1, 2, 4, 5].map((id) => {
        const compressed = id === 4;
        return {
            path: `img/card${id}.webp`,
            packedOffset: compressed ? inline.byteLength : 0,
            packedLength: compressed ? deflated.byteLength : inline.byteLength,
            compressionMethod: compressed ? 8 : 0,
            uncompressedLength: compressed ? decoded.byteLength : inline.byteLength,
            signature: crc32(compressed ? decoded : inline),
        };
    });
    const plan = createGenerationMediaIndex(records, blob.size);
    if (plan === null) { throw new Error('Dense media fixture was not admitted'); }
    return {blob, inline, decoded, deflated, records, plan};
}

function createStagingDatabase() {
    class WritableFileHandle {
        createWritable() {}
    }
    vi.stubGlobal('FileSystemFileHandle', WritableFileHandle);
    const database = new DictionaryDatabase();
    Reflect.set(database, '_db', {});
    Reflect.set(database, '_bulkImportState', 'active');
    Reflect.set(database, '_bulkImportTransactionOpen', true);
    Reflect.set(database, '_bulkImportJournalRecord', {sessionId: generation});
    return database;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('Dictionary generation media storage', () => {
    test('reuses an unchanged immutable index with holes and nonphysical reference order', async () => {
        stubOpfs();
        const {blob, records, plan, inline, deflated} = createPack();
        const before = new Uint8Array(plan.index);
        const selected = restrictGenerationMediaIndex(plan, records.map(({path}) => path).reverse());
        if (selected === null) { throw new Error('Complete image selection was declined'); }
        expect(selected.index).toBe(plan.index);
        expect(selected.index).toEqual(before);
        expect(selected.descriptor).toEqual(plan.descriptor);

        const writer = new DictionaryGenerationMediaStore();
        await writer.write(generation, blob, selected);
        const reopened = new DictionaryGenerationMediaStore();
        for (const {path} of records) {
            const stored = await reopened.read(generation, selected.descriptor, path);
            expect(stored === null ? null : new Uint8Array(stored.content)).toEqual(path.endsWith('4.webp') ? deflated : inline);
        }
        await expect(reopened.read(generation, selected.descriptor, 'img/card3.webp')).resolves.toBeNull();
    });

    test('copies only selected index bytes before removing an occupied slot', () => {
        const {records, plan} = createPack();
        const backing = new Uint8Array(plan.index.length + 17).fill(0xa5);
        backing.set(plan.index, 7);
        const index = backing.subarray(7, 7 + plan.index.length);
        const source = {...plan, index};
        const before = new Uint8Array(backing);
        const complete = restrictGenerationMediaIndex(source, records.map(({path}) => path));
        const subset = restrictGenerationMediaIndex(source, ['img/card1.webp', 'img/card4.webp']);
        if (complete === null || subset === null) { throw new Error('Image selection was declined'); }
        expect(complete.index).toBe(index);
        expect(subset.index.buffer).not.toBe(backing.buffer);
        expect(subset.index.byteOffset).toBe(0);
        expect(subset.index.byteLength).toBe(index.byteLength);
        expect(subset.descriptor.count).toBe(2);
        expect(backing).toEqual(before);
        expect(complete.index).toEqual(plan.index);
    });

    test('snapshots a reused complete index when selecting a staged payload', async () => {
        stubOpfs();
        const {blob, records, plan, inline} = createPack();
        const sourceBytes = new Uint8Array(plan.index);
        const store = new DictionaryGenerationMediaStore();
        const staged = store.stage(generation, blob, plan);
        const selected = restrictGenerationMediaIndex(plan, records.map(({path}) => path));
        if (selected === null) { throw new Error('Complete image selection was declined'); }
        expect(selected.index).toBe(plan.index);
        staged.select(selected);
        expect(plan.index).toEqual(sourceBytes);
        plan.index.fill(0);
        await staged.promise;
        const reopened = new DictionaryGenerationMediaStore();
        const stored = await reopened.read(generation, selected.descriptor, 'img/card1.webp');
        expect(stored === null ? null : new Uint8Array(stored.content)).toEqual(inline);
    });

    test('does not reuse an index with an unselected occupied slot even if the declared count matches', async () => {
        stubOpfs();
        const {blob, plan, inline} = createPack();
        const selected = restrictGenerationMediaIndex({...plan, descriptor: {...plan.descriptor, count: 1}}, ['img/card1.webp']);
        if (selected === null) { throw new Error('Image selection was declined'); }
        expect(selected.index).not.toBe(plan.index);
        const store = new DictionaryGenerationMediaStore();
        await store.write(generation, blob, selected);
        const first = await store.read(generation, selected.descriptor, 'img/card1.webp');
        expect(first === null ? null : new Uint8Array(first.content)).toEqual(inline);
        for (const id of [2, 3, 4, 5]) {
            await expect(store.read(generation, selected.descriptor, `img/card${id}.webp`)).resolves.toBeNull();
        }
    });

    test('terminates speculative work on cancellation even if a result arrives later', async () => {
        vi.useFakeTimers();
        try {
            const terminate = vi.fn();
            const postMessage = vi.fn();
            /** @type {((message: {data: unknown}) => void)|null} */
            let sendResult = null;
            vi.stubGlobal('Worker', class {
                /** @param {((message: {data: unknown}) => void)|null} handler */
                set onmessage(handler) { sendResult = handler; }
                get onmessage() { return sendResult; }
                postMessage = postMessage;
                terminate = terminate;
            });
            const archive = new Blob(['temporary benchmark archive']);
            let cancelled = false;
            const task = startSourceZipMediaPreparation(archive, () => cancelled);
            if (task === null) { throw new Error('Expected a worker preparation task'); }
            expect(postMessage).toHaveBeenCalledWith(archive);
            cancelled = true;
            await vi.advanceTimersByTimeAsync(50);
            await expect(task.result).resolves.toBeNull();
            task.cancel();
            const sender = /** @type {((message: {data: unknown}) => void)|null} */ (sendResult);
            sender?.({data: null});
            expect(terminate).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('publishes only canonical referenced paths from a speculative plan', async () => {
        stubOpfs();
        const {blob, plan, inline, deflated} = createPack();
        expect(restrictGenerationMediaIndex(plan, ['img/card3.webp'])).toBeNull();
        expect(restrictGenerationMediaIndex(plan, ['img/card01.webp'])).toBeNull();
        expect(restrictGenerationMediaIndex(plan, ['img/card1.webp', 'img/card1.webp'])).toBeNull();
        const deduped = restrictGenerationMediaIndex(plan, ['img/card4.webp', 'img/card1.webp', 'img/card4.webp'], true);
        if (deduped === null) { throw new Error('Deduplicated image selection was declined'); }
        expect(deduped.descriptor.count).toBe(2);
        expect(restrictGenerationMediaIndex(plan, ['img/card1.webp', 'img/card3.webp'], true)).toBeNull();
        const subset = restrictGenerationMediaIndex(plan, ['img/card4.webp', 'img/card1.webp']);
        if (subset === null) { throw new Error('Image selection was declined'); }
        expect(deduped.index).toEqual(subset.index);
        expect(subset.descriptor.count).toBe(2);
        const store = new DictionaryGenerationMediaStore();
        await store.write(generation, blob, subset);
        const stored = await store.read(generation, subset.descriptor, 'img/card1.webp');
        const packed = await store.read(generation, subset.descriptor, 'img/card4.webp');
        expect(stored === null ? null : new Uint8Array(stored.content)).toEqual(inline);
        expect(packed === null ? null : new Uint8Array(packed.content)).toEqual(deflated);
        await expect(store.read(generation, subset.descriptor, 'img/card2.webp')).resolves.toBeNull();
        await expect(store.read(generation, subset.descriptor, 'img/card5.webp')).resolves.toBeNull();
    });

    test('serves stored and DEFLATE image bytes through getMedia after reopening', async () => {
        const files = stubOpfs();
        const {blob, inline, decoded, plan} = createPack();
        await new DictionaryGenerationMediaStore().write(generation, blob, plan);
        expect([...files.keys()]).toEqual([generation + '.bin']);
        const database = new DictionaryDatabase();
        Reflect.set(database, '_db', {});
        Reflect.get(database, '_termRecordGenerationByStorage').set('packed media', generation);
        Reflect.get(database, '_generationMediaByDictionary').set('packed media', plan.descriptor);
        const assets = await database.getMedia([
            {dictionary: 'packed media', path: 'img/card4.webp'},
            {dictionary: 'packed media', path: 'img/card1.webp'},
        ]);
        expect(assets.map(({index, mediaType, content}) => ({index, mediaType, bytes: new Uint8Array(content)}))).toEqual([
            {index: 0, mediaType: 'image/webp', bytes: decoded},
            {index: 1, mediaType: 'image/webp', bytes: inline},
        ]);
    });

    test('treats holes and alternate spellings as misses and reclaims only retired generations', async () => {
        const files = stubOpfs();
        const {blob, plan} = createPack();
        const store = new DictionaryGenerationMediaStore();
        await store.write(generation, blob, plan);
        await store.write(retired, blob, plan);
        await expect(store.read(generation, plan.descriptor, 'img/card3.webp')).resolves.toBeNull();
        await expect(store.read(generation, plan.descriptor, 'img/card01.webp')).resolves.toBeNull();
        await store.removeOrphans(new Set([generation]));
        expect([...files.keys()]).toEqual([generation + '.bin']);
        await store.remove(generation);
        await store.remove(generation);
        expect(files.size).toBe(0);
    });

    test('rejects swapped occupied rows and a zeroed row before returning payload data', async () => {
        const files = stubOpfs();
        const {blob, plan} = createPack();
        await new DictionaryGenerationMediaStore().write(generation, blob, plan);
        const name = generation + '.bin';
        const file = files.get(name);
        if (typeof file === 'undefined') { throw new Error('Missing generated fixture'); }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const rowBytes = plan.index.byteLength / plan.descriptor.slotCount;
        const indexStart = bytes.byteLength - plan.index.byteLength - blob.size;
        const first = indexStart;
        const fourth = indexStart + rowBytes * 3;
        const saved = bytes.slice(first, first + rowBytes);
        bytes.copyWithin(first, fourth, fourth + rowBytes);
        bytes.set(saved, fourth);
        files.set(name, new File([bytes], name));
        const store = new DictionaryGenerationMediaStore();
        await expect(store.read(generation, plan.descriptor, 'img/card1.webp')).rejects.toThrow('row identity mismatch');
        await expect(store.read(generation, plan.descriptor, 'img/card4.webp')).rejects.toThrow('row identity mismatch');

        // Erasing either an occupied slot or a checked hole is corruption.
        const original = new Uint8Array(await file.arrayBuffer());
        original.fill(0, first, first + rowBytes);
        const hole = first + 2 * rowBytes;
        original.fill(0, hole, hole + rowBytes);
        files.set(name, new File([original], name));
        await expect(store.read(generation, plan.descriptor, 'img/card1.webp')).rejects.toThrow('row identity mismatch');
        await expect(store.read(generation, plan.descriptor, 'img/card3.webp')).rejects.toThrow('row identity mismatch');
    });

    test('rejects another generation with the same exact file size', async () => {
        const files = stubOpfs();
        const {blob, plan} = createPack();
        const store = new DictionaryGenerationMediaStore();
        await store.write(generation, blob, plan);
        await store.write(retired, blob, plan);
        const original = files.get(generation + '.bin');
        const former = files.get(retired + '.bin');
        if (typeof former === 'undefined' || typeof original === 'undefined') { throw new Error('Missing generated fixtures'); }
        expect(former.size).toBe(original.size);
        files.set(generation + '.bin', former);
        await expect(store.read(generation, plan.descriptor, 'img/card1.webp')).rejects.toThrow('file identity mismatch');
        files.set(generation + '.bin', original);
        await expect(store.read(generation, plan.descriptor, 'img/card1.webp')).resolves.toMatchObject({method: 0});
        await expect(store.inspect(generation, {...plan.descriptor, suffix: '.png'})).rejects.toThrow('file identity mismatch');
    });

    test.each(['remove', 'reset'])('evicts snapshots opened during %s', async (action) => {
        const {blob, plan} = createPack();
        const store = new DictionaryGenerationMediaStore();
        stubOpfs({beforeRemove: async () => await store.inspect(generation, plan.descriptor)});
        await store.write(generation, blob, plan);
        await (action === 'remove' ? store.remove(generation) : store.reset());
        await expect(store.inspect(generation, plan.descriptor)).rejects.toThrow(/not found|Missing generation media directory/);
        await store.write(generation, blob, plan);
        await expect(store.inspect(generation, plan.descriptor)).resolves.toBeUndefined();
    });

    test('clearing a pending range snapshot prevents validation from caching it again', async () => {
        const {blob, plan} = createPack();
        const store = new DictionaryGenerationMediaStore();
        const files = stubOpfs({onSnapshot: () => store.clearReadSnapshots()});
        const staged = store.stageRanges(generation, plan.descriptor);
        await staged.appendRange(0, blob);
        staged.select(plan);
        await staged.promise;
        files.clear();
        await expect(store.inspect(generation, plan.descriptor)).rejects.toThrow('File not found');
    });

    test('reopens storage after the first OPFS root request fails', async () => {
        stubOpfs();
        const {blob, plan} = createPack();
        await new DictionaryGenerationMediaStore().write(generation, blob, plan);
        const store = new DictionaryGenerationMediaStore();
        const failure = new DOMException('Temporarily unavailable', 'NotReadableError');
        const open = vi.spyOn(navigator.storage, 'getDirectory').mockRejectedValueOnce(failure);
        await expect(store.inspect(generation, plan.descriptor)).rejects.toBe(failure);
        await expect(store.read(generation, plan.descriptor, 'img/card1.webp')).resolves.toMatchObject({method: 0});
        expect(open).toHaveBeenCalledTimes(2);
    });

    test('range staging retains the original namespace if the caller reuses its geometry', async () => {
        stubOpfs();
        const {blob, plan} = createPack();
        const store = new DictionaryGenerationMediaStore();
        const geometry = {...plan.descriptor};
        const staged = store.stageRanges(generation, geometry);
        geometry.prefix = 'another/';
        try {
            await staged.appendRange(0, blob);
            expect(() => staged.select({...plan, descriptor: {...geometry}})).toThrow('does not match staged geometry');
            staged.select(plan);
            await staged.promise;
        } finally {
            staged.cancel();
            await Promise.allSettled([staged.promise]);
        }
    });

    test('reports a missing pack at startup without hiding other dictionary data', async () => {
        stubOpfs();
        const {plan} = createPack();
        const database = new DictionaryDatabase();
        Reflect.get(database, '_termRecordGenerationByStorage').set('packed media', generation);
        Reflect.get(database, '_generationMediaByDictionary').set('packed media', plan.descriptor);
        await database._checkStartupGenerationMediaHealth();
        expect(database.getStartupGenerationMediaHealth()).toEqual({
            checkedCount: 1,
            unavailable: [{dictionary: 'packed media', reason: expect.stringContaining('Missing generation media')}],
        });
        expect(Reflect.get(database, '_generationMediaByDictionary').has('packed media')).toBe(true);
    });

    test('does not return a media read resumed after connection cleanup began', async () => {
        const {inline, plan} = createPack();
        const entered = deferPromise();
        const resume = deferPromise();
        const database = new DictionaryDatabase();
        Reflect.set(database, '_db', {});
        Reflect.get(database, '_termRecordGenerationByStorage').set('packed media', generation);
        Reflect.get(database, '_generationMediaByDictionary').set('packed media', plan.descriptor);
        const store = /** @type {DictionaryGenerationMediaStore} */ (Reflect.get(database, '_generationMediaStore'));
        vi.spyOn(store, 'read').mockImplementation(async () => {
            entered.resolve(void 0);
            await resume.promise;
            return {content: inline.buffer, method: 0, outputLength: inline.byteLength, signature: crc32(inline)};
        });
        const reading = database.getMedia([{dictionary: 'packed media', path: 'img/card1.webp'}]);
        const rejected = expect(reading).rejects.toThrow('Dictionary media state changed');
        await entered.promise;
        try {
            database._beginExclusiveDatabaseCleanup();
        } finally {
            resume.resolve(void 0);
        }
        await rejected;
    });

    test('joins a delayed writer before clearing rollback ownership or publishing', async () => {
        const {blob, plan} = createPack();
        const entered = deferPromise();
        const resume = deferPromise();
        const database = new DictionaryDatabase();
        const sqlite = /** @type {import('@sqlite.org/sqlite-wasm').Database} */ (/** @type {unknown} */ ({exec: vi.fn()}));
        Reflect.set(database, '_db', sqlite);
        Reflect.set(database, '_bulkImportState', 'active');
        Reflect.set(database, '_bulkImportTransactionOpen', true);
        Reflect.set(database, '_bulkImportJournalRecord', {sessionId: generation});
        const store = /** @type {DictionaryGenerationMediaStore} */ (Reflect.get(database, '_generationMediaStore'));
        const journal = /** @type {import('../ext/js/dictionary/dictionary-import-journal.js').DictionaryImportJournal} */ (Reflect.get(database, '_importJournal'));
        const supportsWrite = vi.spyOn(DictionaryGenerationMediaStore, 'supportsWrite').mockReturnValue(true);
        const remove = vi.spyOn(store, 'remove').mockResolvedValue(void 0);
        const clear = vi.spyOn(journal, 'clear').mockResolvedValue(void 0);
        vi.spyOn(store, 'write').mockImplementation(async () => {
            entered.resolve(void 0);
            await resume.promise;
        });

        const writing = database.writeGenerationMedia(blob, plan);
        await entered.promise;
        let published = false;
        const publicationCheck = database._awaitGenerationMediaPublication(plan.descriptor).then(() => { published = true; });
        const rollback = database._rollbackBulkImport(sqlite, [], false, false);
        try {
            await Promise.resolve();
            expect(published).toBe(false);
            await expect(database._awaitGenerationMediaPublication({...plan.descriptor, suffix: '.png'})).rejects.toThrow('does not match the owned write');
            expect(remove).not.toHaveBeenCalled();
            expect(clear).not.toHaveBeenCalled();
        } finally {
            resume.resolve(void 0);
            supportsWrite.mockRestore();
            await writing;
            await publicationCheck;
            await rollback;
        }
        expect(remove).toHaveBeenCalledExactlyOnceWith(generation);
        expect(clear).toHaveBeenCalledOnce();
    });

    test('writes the payload once before selection and patches the same open writable', async () => {
        const payloadWritten = deferPromise();
        const {blob, inline, plan} = createPack();
        /** @type {string[]} */
        const events = [];
        /** @type {Array<{position: number, data: Blob}>} */
        const writes = [];
        const files = stubOpfs({
            async onOpen() { events.push('open'); },
            async onWrite(position, data) {
                writes.push({position, data});
                if (data === blob) { payloadWritten.resolve(void 0); }
            },
            onClose() { events.push('close'); },
            onAbort() { events.push('abort'); },
        });
        const database = createStagingDatabase();
        const staged = database.stageGenerationMediaPayload(blob, plan);
        await payloadWritten.promise;
        try {
            expect(writes).toEqual([{position: 512 + plan.index.byteLength, data: blob}]);
            expect(files.get(generation + '.bin')?.size).toBe(0);
            await expect(database._awaitGenerationMediaPublication(plan.descriptor)).rejects.toThrow('does not match the owned write');
            const narrowed = restrictGenerationMediaIndex(plan, ['img/card1.webp']);
            if (narrowed === null) { throw new Error('Expected the narrowed fixture'); }
            await staged.seal(narrowed);
            await database._awaitGenerationMediaPublication(narrowed.descriptor);
            expect(events).toEqual(['open', 'close']);
            expect(writes.map(({position, data}) => [position, data.size])).toEqual([
                [512 + plan.index.byteLength, blob.size], [0, 512 + plan.index.byteLength],
            ]);
            const reopened = new DictionaryGenerationMediaStore();
            expect(new Uint8Array((await reopened.read(generation, narrowed.descriptor, 'img/card1.webp'))?.content ?? new ArrayBuffer(0))).toEqual(inline);
            await expect(reopened.read(generation, narrowed.descriptor, 'img/card4.webp')).resolves.toBeNull();
        } finally {
            await staged.discard();
        }
    });

    test('stages source ranges before validation and publishes only after the checked index arrives', async () => {
        const {blob, plan, inline} = createPack();
        const files = stubOpfs();
        const database = createStagingDatabase();
        const {dataBytes: _dataBytes, ...geometry} = plan.descriptor;
        const staged = database.stageGenerationMediaPayloadRanges(geometry);
        const split = Math.floor(blob.size / 2);
        await Promise.all([
            staged.appendRange(0, blob.slice(0, split)),
            staged.appendRange(split, blob.slice(split)),
        ]);
        expect(files.get(generation + '.bin')?.size).toBe(0);
        await expect(database._awaitGenerationMediaPublication(plan.descriptor)).rejects.toThrow('does not match the owned write');
        await staged.seal(plan);
        await database._awaitGenerationMediaPublication(plan.descriptor);
        const reopened = new DictionaryGenerationMediaStore();
        await expect(reopened.read(generation, plan.descriptor, 'img/card1.webp')).resolves.toMatchObject({content: inline.buffer});
        await staged.discard();
    });

    test('reclaims quota-failed source ranges before the single-blob fallback', async () => {
        /** @type {string[]} */
        const events = [];
        let failRangeWrite = true;
        const files = stubOpfs({
            async onWrite(position) {
                events.push(`write:${position}`);
                if (position > 0 && failRangeWrite) {
                    failRangeWrite = false;
                    throw new DOMException('Quota exceeded', 'QuotaExceededError');
                }
            },
            onAbort() { events.push('abort'); },
            onRemove() { events.push('remove'); },
            onClose() { events.push('close'); },
        });
        const database = createStagingDatabase();
        const {blob, plan} = createPack();
        const {dataBytes: _dataBytes, ...geometry} = plan.descriptor;
        const staged = database.stageGenerationMediaPayloadRanges(geometry);
        await expect(staged.appendRange(0, blob)).rejects.toThrow('Quota exceeded');
        await expect(staged.seal(plan)).rejects.toThrow('Quota exceeded');
        await staged.discard();
        expect(files.size).toBe(0);
        expect(database._generationMediaWrite).toBeNull();
        await expect(database.writeGenerationMedia(blob, plan)).resolves.toBe(true);
        await expect(database._awaitGenerationMediaPublication(plan.descriptor)).resolves.toBeUndefined();
        expect(events).toEqual([`write:${512 + plan.index.byteLength}`, 'abort', 'remove', 'write:0', 'close']);
        expect(files.size).toBe(1);
    });

    test('handles failed range setup when every append is rejected before joining the write chain', async () => {
        const files = stubOpfs({async onOpen() { throw new Error('Range setup failed'); }});
        const database = createStagingDatabase();
        const {plan} = createPack();
        const {dataBytes: _dataBytes, ...geometry} = plan.descriptor;
        const staged = database.stageGenerationMediaPayloadRanges(geometry);
        await expect(staged.appendRange(0, new Blob())).rejects.toThrow('Invalid generation media source range');
        await staged.discard();
        expect(files.size).toBe(0);
        expect(database.canWriteGenerationMedia()).toBe(true);
    });

    test('cancels and joins an in-flight source range before rollback removes its file', async () => {
        const entered = deferPromise();
        const resume = deferPromise();
        /** @type {string[]} */
        const events = [];
        const files = stubOpfs({
            async onWrite() {
                events.push('write-start');
                entered.resolve(void 0);
                await resume.promise;
                events.push('write-finish');
            },
            onAbort() { events.push('abort'); },
            onClose() { events.push('close'); },
            onRemove() { events.push('remove'); },
        });
        const database = createStagingDatabase();
        const {blob, plan} = createPack();
        const {dataBytes: _dataBytes, ...geometry} = plan.descriptor;
        const staged = database.stageGenerationMediaPayloadRanges(geometry);
        const append = staged.appendRange(0, blob);
        await entered.promise;
        const discarded = staged.discard();
        const rollback = database._rollbackGenerationMedia(generation);
        try {
            expect(files.has(generation + '.bin')).toBe(true);
            expect(events).toEqual(['write-start']);
        } finally {
            resume.resolve(void 0);
            await Promise.all([append, discarded, rollback]);
        }
        expect(events).toEqual(['write-start', 'write-finish', 'abort', 'remove']);
        expect(files.has(generation + '.bin')).toBe(false);
        expect(database.canWriteGenerationMedia()).toBe(true);
    });

    test('cancels a delayed open and joins the single cleanup without selecting an index', async () => {
        const opened = deferPromise();
        const resume = deferPromise();
        /** @type {string[]} */
        const events = [];
        const files = stubOpfs({
            async onOpen() { opened.resolve(void 0); await resume.promise; },
            async onWrite() { events.push('write'); },
            onAbort() { events.push('abort'); },
            onRemove() { events.push('remove'); },
        });
        const database = createStagingDatabase();
        const {blob, plan} = createPack();
        const staged = database.stageGenerationMediaPayload(blob, plan);
        await opened.promise;
        const discarded = staged.discard();
        const rolledBack = database._rollbackGenerationMedia(generation);
        try {
            expect(files.has(generation + '.bin')).toBe(true);
            expect(events).toEqual([]);
        } finally {
            resume.resolve(void 0);
            await Promise.all([discarded, rolledBack]);
        }
        expect(events).toEqual(['abort', 'remove']);
        expect(files.has(generation + '.bin')).toBe(false);
        expect(database.canWriteGenerationMedia()).toBe(true);
    });

    test('rejects mismatched slot geometry and cancels during an in-flight payload write', async () => {
        const writing = deferPromise();
        const resume = deferPromise();
        /** @type {string[]} */
        const events = [];
        const files = stubOpfs({
            async onWrite() { writing.resolve(void 0); await resume.promise; },
            onAbort() { events.push('abort'); },
            onClose() { events.push('close'); },
            onRemove() { events.push('remove'); },
        });
        const database = createStagingDatabase();
        const {blob, plan} = createPack();
        const staged = database.stageGenerationMediaPayload(blob, plan);
        await writing.promise;
        try {
            await expect(staged.seal({...plan, descriptor: {...plan.descriptor, firstId: 2}})).rejects.toThrow('does not match staged generation media geometry');
            expect(events).toEqual([]);
        } finally {
            const discarded = staged.discard();
            resume.resolve(void 0);
            await discarded;
        }
        expect(events).toEqual(['abort', 'remove']);
        expect(files.has(generation + '.bin')).toBe(false);
    });

    test('cleans a failed positioned write before using the ordinary single-write fallback', async () => {
        /** @type {string[]} */
        const events = [];
        const files = stubOpfs({
            async onWrite(position) {
                events.push(`write:${position}`);
                if (position > 0) { throw new Error('Positioned write failed'); }
            },
            onAbort() { events.push('abort'); },
            onRemove() { events.push('remove'); },
            onClose() { events.push('close'); },
        });
        const database = createStagingDatabase();
        const {blob, plan} = createPack();
        const staged = database.stageGenerationMediaPayload(blob, plan);
        await expect(staged.seal(plan)).rejects.toThrow('Positioned write failed');
        await staged.discard();
        expect(files.size).toBe(0);
        await database.writeGenerationMedia(blob, plan);
        await database._awaitGenerationMediaPublication(plan.descriptor);
        expect(events).toEqual([`write:${512 + plan.index.byteLength}`, 'abort', 'remove', 'write:0', 'close']);
        expect(files.size).toBe(1);
    });

    test('reclaims a failed pack before allowing ordinary media storage to continue', async () => {
        const files = stubOpfs({
            async onWrite() { throw new Error('Pack write failed'); },
        });
        const database = createStagingDatabase();
        const {blob, plan} = createPack();
        await expect(database.writeGenerationMedia(blob, plan)).resolves.toBe(false);
        expect(files.size).toBe(0);
        expect(database._generationMediaWrite).toBeNull();
        await expect(database._awaitGenerationMediaPublication(void 0)).resolves.toBeUndefined();
    });

    test('declines duplicate IDs, loose spelling, and out-of-bounds offsets before publication', () => {
        const {blob, records} = createPack();
        expect(createGenerationMediaIndex([...records, records[0]], blob.size)).toBeNull();
        expect(createGenerationMediaIndex([...records, {...records[0], path: 'img/card01.webp'}], blob.size)).toBeNull();
        expect(createGenerationMediaIndex([{...records[0], packedOffset: blob.size}, ...records.slice(1)], blob.size)).toBeNull();
    });

    test('stages source ranges via FileSystemSyncAccessHandle when supported and flushes before close', async () => {
        const {blob, plan, inline} = createPack();
        /** @type {Map<string, Uint8Array>} */
        const buffers = new Map();
        /** @type {string[]} */
        const events = [];
        const directory = {
            /**
             * @param {string} name
             * @param {{create?: boolean}} [options]
             * @returns {Promise<object>}
             */
            async getFileHandle(name, {create = false} = {}) {
                if (!buffers.has(name)) {
                    if (!create) { throw new DOMException('File not found', 'NotFoundError'); }
                    buffers.set(name, new Uint8Array(0));
                }
                return {
                    async getFile() {
                        const data = buffers.get(name);
                        if (typeof data === 'undefined') { throw new DOMException('File not found', 'NotFoundError'); }
                        return new File([new Uint8Array(data)], name);
                    },
                    async createSyncAccessHandle() {
                        events.push('sync-open');
                        return {
                            getSize() { return buffers.get(name)?.byteLength ?? 0; },
                            /** @param {number} size */
                            truncate(size) {
                                const current = buffers.get(name) ?? new Uint8Array(0);
                                const next = new Uint8Array(size);
                                next.set(current.subarray(0, Math.min(current.byteLength, size)));
                                buffers.set(name, next);
                            },
                            /**
                             * @param {Uint8Array} view
                             * @param {{at?: number}} [options]
                             * @returns {number}
                             */
                            write(view, {at = 0} = {}) {
                                const current = buffers.get(name) ?? new Uint8Array(0);
                                const end = at + view.byteLength;
                                const next = end > current.byteLength ? new Uint8Array(end) : current;
                                if (next !== current) { next.set(current); }
                                next.set(view, at);
                                buffers.set(name, next);
                                return view.byteLength;
                            },
                            flush() { events.push('sync-flush'); },
                            close() { events.push('sync-close'); },
                        };
                    },
                    async createWritable() { throw new Error('Should not fall back to createWritable'); },
                };
            },
            /** @param {string} name */
            async removeEntry(name) {
                buffers.delete(name);
                events.push('remove');
            },
            async *entries() {
                for (const name of buffers.keys()) { yield [name, {kind: 'file'}]; }
            },
        };
        vi.stubGlobal('FileSystemFileHandle', {prototype: {createWritable() {}}});
        vi.stubGlobal('navigator', {
            storage: {
                getDirectory: async () => ({
                    getDirectoryHandle: async () => directory,
                }),
            },
        });
        const database = createStagingDatabase();
        const {dataBytes: _dataBytes, ...geometry} = plan.descriptor;
        const staged = database.stageGenerationMediaPayloadRanges(geometry);
        const split = Math.floor(blob.size / 2);
        await Promise.all([
            staged.appendRange(0, blob.slice(0, split)),
            staged.appendRange(split, blob.slice(split)),
        ]);
        await staged.seal(plan);
        await database._awaitGenerationMediaPublication(plan.descriptor);
        expect(events).toEqual(['sync-open', 'sync-flush', 'sync-close']);
        const reopened = new DictionaryGenerationMediaStore();
        await expect(reopened.read(generation, plan.descriptor, 'img/card1.webp')).resolves.toMatchObject({content: inline.buffer});
        await staged.discard();
    });

    test('merges out-of-order disjoint Uint8Array ranges and rejects overlaps and gaps', async () => {
        stubOpfs();
        const database = createStagingDatabase();
        const {blob, plan, inline} = createPack();
        const allBytes = new Uint8Array(await blob.arrayBuffer());
        const {dataBytes: _dataBytes, ...geometry} = plan.descriptor;
        const cut1 = Math.floor(allBytes.byteLength / 3);
        const cut2 = Math.floor((allBytes.byteLength * 2) / 3);

        const staged = database.stageGenerationMediaPayloadRanges(geometry);
        await staged.appendRange(cut2, allBytes.slice(cut2), allBytes.byteLength);
        await staged.appendRange(0, allBytes.slice(0, cut1), allBytes.byteLength);
        await expect(staged.appendRange(cut1 - 1, allBytes.slice(cut1 - 1, cut2), allBytes.byteLength)).rejects.toThrow('Invalid generation media source range');
        await staged.appendRange(cut1, allBytes.slice(cut1, cut2), allBytes.byteLength);
        await staged.seal(plan);
        await database._awaitGenerationMediaPublication(plan.descriptor);
        const reopened = new DictionaryGenerationMediaStore();
        await expect(reopened.read(generation, plan.descriptor, 'img/card1.webp')).resolves.toMatchObject({content: inline.buffer});
        await staged.discard();

        const gapped = database.stageGenerationMediaPayloadRanges(geometry);
        await gapped.appendRange(0, allBytes.slice(0, cut1), allBytes.byteLength);
        await gapped.appendRange(cut2, allBytes.slice(cut2), allBytes.byteLength);
        await expect(gapped.seal(plan)).rejects.toThrow('do not match the validated span');
        await gapped.discard();
    });

    test('beginSeal overlaps publication with await and supports rollback abort cleanly', async () => {
        const {blob, plan, inline} = createPack();
        const files = stubOpfs();
        const database = createStagingDatabase();
        const {dataBytes: _dataBytes, ...geometry} = plan.descriptor;
        const staged = database.stageGenerationMediaPayloadRanges(geometry);
        await staged.appendRange(0, blob);
        staged.beginSeal(plan);
        await database._awaitGenerationMediaPublication(plan.descriptor);
        const reopened = new DictionaryGenerationMediaStore();
        await expect(reopened.read(generation, plan.descriptor, 'img/card1.webp')).resolves.toMatchObject({content: inline.buffer});
        await staged.discard();

        const abortGate = deferPromise();
        const abortStagedDb = createStagingDatabase();
        const abortFiles = stubOpfs({
            async onWrite(position) {
                if (position > 0) { await abortGate.promise; }
            },
        });
        const abortStaged = abortStagedDb.stageGenerationMediaPayloadRanges(geometry);
        const pendingAppend = abortStaged.appendRange(0, blob);
        abortStaged.beginSeal(plan);
        const rollbackPromise = abortStagedDb._rollbackGenerationMedia(generation);
        abortGate.resolve(void 0);
        await Promise.all([pendingAppend.catch(() => {}), rollbackPromise]);
        expect(abortFiles.has(generation + '.bin')).toBe(false);
    });
});
