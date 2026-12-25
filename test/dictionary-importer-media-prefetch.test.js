/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
import {TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter} from '@zip.js/zip.js';
import {beforeEach, describe, expect, test, vi} from 'vitest';
import {DictionaryImporter} from '../ext/js/dictionary/dictionary-importer.js';
import {RawZipPayloadReader} from '../ext/js/dictionary/term-bank-source-pipeline.js';
import {DictionaryImporterMediaLoader} from './mocks/dictionary-importer-media-loader.js';

const state = vi.hoisted(() => ({
    events: /** @type {string[]} */ ([]),
    readGate: /** @type {((path: string) => Promise<void>)|null} */ (null),
    sizeOverride: /** @type {number|undefined|null} */ (null),
    cancelled: false,
}));

// Substitute only the archive I/O provider. ZIP parsing and decompression, the
// complete importer, requirement resolution and session ownership are real.
vi.mock('../ext/lib/zip.js', async (importOriginal) => {
    const original = /** @type {typeof import('@zip.js/zip.js')} */ (await importOriginal());
    /** @augments {original.ZipReader<unknown>} */
    class ObservedZipReader extends original.ZipReader {
        /** @returns {Promise<import('@zip.js/zip.js').Entry[]>} */
        async getEntries() {
            const entries = await super.getEntries();
            return entries.map((entry) => {
                if (!/\.(?:png|wav)$/i.test(entry.filename) || entry.directory || typeof entry.getData !== 'function') { return entry; }
                const getData = entry.getData;
                const observed = {...entry};
                if (state.sizeOverride !== null) { Reflect.set(observed, 'uncompressedSize', state.sizeOverride); }
                Reflect.set(observed, 'getData', async (/** @type {unknown[]} */ ...args) => {
                    state.events.push(`read:${entry.filename}`);
                    // The override exercises admission estimates only. Restore
                    // the real archive size before decoding/integrity checks.
                    Reflect.set(observed, 'uncompressedSize', entry.uncompressedSize);
                    try {
                        await state.readGate?.(entry.filename);
                        return await Reflect.apply(getData, entry, args);
                    } finally {
                        state.events.push(`settled:${entry.filename}`);
                    }
                });
                return observed;
            });
        }

        /** @returns {Promise<void>} */
        async close() {
            state.events.push('archive-close');
            await super.close();
        }
    }
    return {...original, ZipReader: ObservedZipReader};
});

/** @returns {{promise: Promise<void>, release: () => void}} */
function gate() {
    /** @type {() => void} */
    let release = () => {};
    const promise = new Promise((resolve) => { release = () => resolve(void 0); });
    return {promise, release};
}

/**
 * @param {{missing?: boolean, imageCount?: number, duplicate?: boolean}} [options]
 * @returns {Promise<ArrayBuffer>}
 */
async function archive({missing = false, imageCount = 2, duplicate = false} = {}) {
    const writer = new ZipWriter(new Uint8ArrayWriter(), {level: 0});
    await writer.add('index.json', new TextReader(JSON.stringify({title: 'Media test', revision: '1', format: 3})));
    for (let i = 0; i < imageCount; ++i) {
        const image = duplicate ? 0 : i;
        const row = [`term${i}`, '', '', '', 0, [{type: 'image', path: `image${image}.png`}], i, ''];
        await writer.add(`term_bank_${i + 1}.json`, new TextReader(JSON.stringify([row])));
        if (!missing && (!duplicate || i === 0)) {
            await writer.add(`image${i}.png`, new Uint8ArrayReader(Uint8Array.of(i & 255, 17, 255)));
        }
    }
    if (missing) { await writer.add('unused.png', new Uint8ArrayReader(Uint8Array.of(0))); }
    const bytes = await writer.close();
    return new Uint8Array(bytes).buffer;
}

/**
 * @param {number} [extraImageCount]
 * @returns {Promise<ArrayBuffer>}
 */
async function cssArchive(extraImageCount = 0) {
    const writer = new ZipWriter(new Uint8ArrayWriter(), {level: 0});
    await writer.add('index.json', new TextReader(JSON.stringify({title: 'Media test', revision: '1', format: 3})));
    await writer.add('term_bank_1.json', new TextReader(JSON.stringify([
        ['term', '', '', '', 0, [{type: 'image', path: 'mdict-media/term.png'}], 0, ''],
    ])));
    await writer.add('styles.css', new TextReader('.image { background: url("mdict-media/css%2Fonly.png"); }'));
    await writer.add('mdict-media/term.png', new Uint8ArrayReader(Uint8Array.of(1, 17, 255)));
    await writer.add('mdict-media/css%2Fonly.png', new Uint8ArrayReader(Uint8Array.of(2, 17, 255)));
    for (let index = 0; index < extraImageCount; ++index) {
        await writer.add(`mdict-media/extra${index}.png`, new Uint8ArrayReader(Uint8Array.of(index & 255, 17, 255)));
    }
    await writer.add('unused.png', new Uint8ArrayReader(Uint8Array.of(3, 17, 255)));
    return new Uint8Array(await writer.close()).buffer;
}

/**
 * @param {boolean} [withImage]
 * @returns {Promise<ArrayBuffer>}
 */
async function audioArchive(withImage = false) {
    const writer = new ZipWriter(new Uint8ArrayWriter(), {level: 0});
    await writer.add('index.json', new TextReader(JSON.stringify({title: 'Media test', revision: '1', format: 3})));
    const glossary = [{type: 'structured-content', content: {tag: 'a', href: 'media:mdict-media/audio%252Fping.WAV', content: 'play'}}];
    await writer.add('term_bank_1.json', new TextReader(JSON.stringify([
        ['term', '', '', '', 0, glossary, 0, ''],
    ])));
    await writer.add('mdict-media/audio%2Fping.WAV', new Uint8ArrayReader(Uint8Array.of(82, 73, 70, 70, 0, 255)));
    if (withImage) {
        await writer.add('mdict-media/css.png', new Uint8ArrayReader(Uint8Array.of(1, 17, 255)));
    }
    await writer.add('unused.wav', new Uint8ArrayReader(Uint8Array.of(0)));
    await writer.add('mdict-media/unsafe.html', new TextReader('<script>throw 0;</script>'));
    return new Uint8Array(await writer.close()).buffer;
}

/**
 * @typedef {{
 * isPrepared: () => boolean,
 * setImportOptimizationFlags: () => void,
 * setTermEntryContentDedupEnabled: () => void,
 * setImportDebugLogging: () => void,
 * dictionaryExists: () => Promise<boolean>,
 * addWithResult: () => Promise<number>,
 * startBulkImport: import('vitest').Mock<() => Promise<string>>,
 * finishBulkImport: import('vitest').Mock<() => Promise<object>>,
 * abortBulkImport: import('vitest').Mock<() => Promise<void>>,
 * deleteDictionaryImportPlaceholder: import('vitest').Mock<() => Promise<void>>,
 * getLastBulkAddTermsMetrics: () => null,
 * queuePendingTermContentImportWrites: () => Promise<void>,
 * bulkAdd: import('vitest').Mock<(store: string, entries: unknown[]) => Promise<void>>,
 * }} TestDatabase
 */

/** @returns {TestDatabase} */
function database() {
    return {
        isPrepared: () => true,
        setImportOptimizationFlags() {},
        setTermEntryContentDedupEnabled() {},
        setImportDebugLogging() {},
        dictionaryExists: async () => false,
        addWithResult: async () => 1,
        startBulkImport: vi.fn(async () => 'media-import-session'),
        finishBulkImport: vi.fn(async () => { state.events.push('commit'); return {}; }),
        abortBulkImport: vi.fn(async () => { state.events.push('abort'); }),
        deleteDictionaryImportPlaceholder: vi.fn(async () => {}),
        getLastBulkAddTermsMetrics: () => null,
        queuePendingTermContentImportWrites: async () => {},
        bulkAdd: vi.fn(/**
                        * @param {string} store
                        * @param {unknown[]} entries
                        */ async (store, entries) => {
                state.events.push(`${store}:${entries.length}`);
            },
        ),
    };
}

/**
 * @param {ArrayBuffer|Blob} bytes
 * @param {ReturnType<typeof database>} db
 * @param {Partial<import('dictionary-importer').ImportDetails> & {disableTermBankWasmFastPath?: boolean}} [options]
 * @param {((data: import('dictionary-importer').ProgressData) => void)|undefined} [onProgress]
 * @returns {Promise<import('dictionary-importer').ImportResult>}
 */
async function run(bytes, db, options = {}, onProgress = void 0) {
    const importer = new DictionaryImporter(new DictionaryImporterMediaLoader(), onProgress, () => state.cancelled);
    return await importer.importDictionary(
        /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (db)),
        bytes instanceof Blob ? bytes : new Blob([bytes]),
        /** @type {import('dictionary-importer').ImportDetails} */ ({
            skipImageMetadata: true,
            zipUseWebWorkers: false,
            enableTermEntryContentDedup: false,
            disableTermBankWasmFastPath: true,
            ...options,
        }),
    );
}

beforeEach(() => {
    state.events = [];
    state.readGate = null;
    state.sizeOverride = null;
    state.cancelled = false;
});

describe('bounded referenced-media prefetch', () => {
    test('does not reread images or audio already persisted by the artifact path', async () => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
        const importedPaths = ['mdict-media/prior.wav', 'mdict-media/prior.png'];
        /** @type {Map<string, unknown>} */
        const files = new Map();
        for (const path of importedPaths) {
            files.set(path, {filename: path, getData: vi.fn(() => { throw new Error('Already imported media was read again'); })});
        }
        files.set('mdict-media/new.wav', {filename: 'mdict-media/new.wav', bytes: Uint8Array.of(0, 1, 255)});
        const fileMap = /** @type {import('dictionary-importer').ArchiveFileMap} */ (/** @type {unknown} */ (files));
        const write = vi.fn();
        await Reflect.get(importer, '_importMdictMediaFiles').call(importer, fileMap, 'Media test', importedPaths.map((path) => ({path})), write);
        expect(write).toHaveBeenCalledOnce();
        expect(write).toHaveBeenCalledWith([
            expect.objectContaining({path: 'mdict-media/new.wav', mediaType: 'audio/wav', content: Uint8Array.of(0, 1, 255).buffer}),
        ]);
    });

    test.each([false, true])('retains converted MDX audio with exact identity (withImage=%s)', async (withImage) => {
        const db = database();
        const result = await run(await audioArchive(withImage), db);
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(withImage ? 2 : 1);
        const media = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').flatMap(([, entries]) => entries);
        expect(media).toContainEqual({
            dictionary: 'Media test',
            path: 'mdict-media/audio%2Fping.WAV',
            mediaType: 'audio/wav',
            width: 0,
            height: 0,
            content: Uint8Array.of(82, 73, 70, 70, 0, 255).buffer,
        });
        expect(state.events.filter((event) => event === 'read:mdict-media/audio%2Fping.WAV')).toHaveLength(1);
        expect(state.events).not.toContain('read:unused.wav');
        expect(media).not.toEqual(expect.arrayContaining([expect.objectContaining({path: 'mdict-media/unsafe.html'})]));
    });

    test('audio read failure rolls back instead of publishing an unusable link', async () => {
        const failure = new Error('Audio read failed');
        state.readGate = async (path) => {
            if (path.endsWith('.WAV')) { throw failure; }
        };
        const db = database();
        const result = await run(await audioArchive(), db);
        expect(result.result).toBeNull();
        expect(result.errors).toContain(failure);
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
        expect(db.finishBulkImport).not.toHaveBeenCalled();
        expect(state.events.indexOf('archive-close')).toBeGreaterThan(state.events.indexOf('settled:mdict-media/audio%2Fping.WAV'));
    });

    test('cancellation during audio loading prevents publication', async () => {
        state.readGate = async (path) => {
            if (path.endsWith('.WAV')) { state.cancelled = true; }
        };
        const db = database();
        const result = await run(await audioArchive(), db);
        expect(result.result).toBeNull();
        expect(result.errors.some(({message}) => message.includes('cancelled'))).toBe(true);
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
        expect(db.finishBulkImport).not.toHaveBeenCalled();
    });

    test('disabled media imports do not read converted audio', async () => {
        const db = database();
        const result = await run(await audioArchive(), db, {skipMediaImport: true});
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(0);
        expect(state.events.some((event) => event.startsWith('read:'))).toBe(false);
    });

    test.each([
        {skipImageMetadata: true, disableTermBankWasmFastPath: true},
        {skipImageMetadata: false, disableTermBankWasmFastPath: true},
        {skipImageMetadata: true, disableTermBankWasmFastPath: false},
        {skipImageMetadata: false, disableTermBankWasmFastPath: false},
    ])('retains CSS-only converted MDX images without duplicating term images ($skipImageMetadata/$disableTermBankWasmFastPath)', async (options) => {
        const db = database();
        const result = await run(await cssArchive(), db, options);
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(2);
        const media = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').flatMap(([, entries]) => entries);
        expect(media).toHaveLength(2);
        expect(media).toEqual(expect.arrayContaining([
            expect.objectContaining({path: 'mdict-media/term.png', content: Uint8Array.of(1, 17, 255).buffer}),
            expect.objectContaining({path: 'mdict-media/css%2Fonly.png', content: Uint8Array.of(2, 17, 255).buffer}),
        ]));
        expect(state.events.filter((event) => event === 'read:mdict-media/term.png')).toHaveLength(1);
        expect(state.events.filter((event) => event === 'read:mdict-media/css%2Fonly.png')).toHaveLength(1);
        expect(state.events).not.toContain('read:unused.png');
    });

    test('imports converted MDX media across bounded batches', async () => {
        const db = database();
        const result = await run(await cssArchive(260), db);
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(262);
        const batches = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').map(([, entries]) => entries);
        expect(batches.every((batch) => batch.length <= 128)).toBe(true);
        const paths = batches.flat().map((entry) => /** @type {{path: string}} */ (entry).path);
        expect(new Set(paths).size).toBe(262);
        expect(paths).toContain('mdict-media/extra259.png');
    });

    test('CSS-only media failure rolls back and preserves the read error', async () => {
        const failure = new Error('CSS media read failed');
        state.readGate = async (path) => {
            if (path.includes('css%2Fonly')) { throw failure; }
        };
        const db = database();
        const result = await run(await cssArchive(), db);
        expect(result.result).toBeNull();
        expect(result.errors).toContain(failure);
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
        expect(db.finishBulkImport).not.toHaveBeenCalled();
        expect(state.events.indexOf('archive-close')).toBeGreaterThan(state.events.indexOf('settled:mdict-media/css%2Fonly.png'));
    });

    test('cancellation during CSS-only media loading prevents publication', async () => {
        state.readGate = async (path) => {
            if (path.includes('css%2Fonly')) { state.cancelled = true; }
        };
        const db = database();
        const result = await run(await cssArchive(), db);
        expect(result.result).toBeNull();
        expect(result.errors.some(({message}) => message.includes('cancelled'))).toBe(true);
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
        expect(db.finishBulkImport).not.toHaveBeenCalled();
    });

    test('disabled media imports do not read CSS-only assets', async () => {
        const db = database();
        const result = await run(await cssArchive(), db, {skipMediaImport: true});
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(0);
        expect(state.events.some((event) => event.startsWith('read:'))).toBe(false);
    });

    test('does not initialize the raw cache for an uncached small Blob on the ordinary source path', async () => {
        let wholeArchiveReads = 0;
        class UncachedArchiveBlob extends Blob {
            /**
             * @override
             * @returns {Promise<ArrayBuffer>}
             */
            async arrayBuffer() {
                ++wholeArchiveReads;
                throw new Error('Media must not initialize the raw archive cache');
            }
        }
        const db = database();
        const result = await run(new UncachedArchiveBlob([await archive()]), db);
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(2);
        expect(wholeArchiveReads).toBe(0);
        expect(state.events.indexOf('read:image0.png')).toBeGreaterThanOrEqual(0);
        expect(state.events.indexOf('read:image0.png')).toBeLessThan(state.events.lastIndexOf('terms:1'));
        expect(state.events.indexOf('media:2')).toBeLessThan(state.events.indexOf('commit'));
    });

    test('reads referenced media before all terms finish and writes it before commit', async () => {
        const db = database();
        const result = await run(await archive(), db);
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(2);
        expect(state.events.indexOf('read:image0.png')).toBeLessThan(state.events.lastIndexOf('terms:1'));
        expect(state.events.indexOf('media:2')).toBeLessThan(state.events.indexOf('commit'));
        expect(state.events.filter((event) => event === 'archive-close')).toHaveLength(1);
        const media = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').flatMap(([, entries]) => entries);
        expect(media).toHaveLength(2);
        for (const entry of media) {
            const value = /** @type {{path: string, content: ArrayBuffer}} */ (entry);
            const index = Number(value.path.replace(/\D/g, ''));
            expect(new Uint8Array(value.content)).toEqual(Uint8Array.of(index, 17, 255));
        }
    });

    test.each([void 0, -1, 0.5, Number.NaN, 9 * 1024 * 1024])('defers unsupported or over-budget size %s', async (size) => {
        state.sizeOverride = size;
        const result = await run(await archive(), database());
        expect(result.errors).toEqual([]);
        expect(state.events.indexOf('read:image0.png')).toBeGreaterThan(state.events.lastIndexOf('terms:1'));
    });

    test.each(['image', 'structured-content-image'])('releases %s term references before draining deferred media', async (type) => {
        state.sizeOverride = void 0;
        const path = 'portrait.png';
        const presentation = {
            path,
            width: 40,
            height: 60,
            title: 'Portrait',
            alt: 'Character',
            description: 'Retained presentation',
            collapsed: false,
            collapsible: true,
            data: {caption: 'kept in glossary'},
        };
        const glossary = type === 'image' ?
            {type: 'image', ...presentation} :
            {type: 'structured-content', content: {tag: 'img', ...presentation, border: '1px solid', sizeUnits: 'em'}};
        const writer = new ZipWriter(new Uint8ArrayWriter(), {level: 0});
        await writer.add('index.json', new TextReader(JSON.stringify({title: 'Media test', revision: '1', format: 3})));
        await writer.add('term_bank_1.json', new TextReader(JSON.stringify([
            ['名前', 'なまえ', '', '', 0, [glossary], 0, ''],
        ])));
        await writer.add(path, new Uint8ArrayReader(Uint8Array.of(7, 17, 255)));
        const db = database();
        const compact = vi.spyOn(DictionaryImporter.prototype, '_createDeferredMediaRequirement');
        const expected = {
            ...(type === 'image' ? {type: 'image'} : {tag: 'img', border: '1px solid', sizeUnits: 'em'}),
            ...presentation,
            width: 0,
            height: 0,
            preferredWidth: 40,
            preferredHeight: 60,
        };
        /** @type {unknown[]} */
        const written = [];
        db.bulkAdd.mockImplementation(async (store, entries) => {
            state.events.push(`${store}:${entries.length}`);
            if (store !== 'terms') { return; }
            const row = /** @type {import('dictionary-database').DatabaseTermEntry} */ (entries[0]);
            const value = row.glossary[0];
            const target = type === 'image' ? value : Reflect.get(/** @type {object} */ (value), 'content');
            expect(target).toEqual(expected);
            written.push(target);
            // The term sink owns the serialized image at this point. A later
            // media read must not mutate it or require a reference to its row.
            Object.freeze(target);
        });
        try {
            const result = await run(new Uint8Array(await writer.close()).buffer, db);
            expect(result.errors).toEqual([]);
            expect(result.result?.counts?.media.total).toBe(1);
            expect(written).toEqual([expected]);
            expect(compact).toHaveBeenCalledOnce();
            expect(compact.mock.results[0].value).toEqual({
                type, source: {path}, dictionary: 'Media test', expression: '名前', reading: 'なまえ',
            });
            const original = compact.mock.calls[0][0];
            expect(compact.mock.results[0].value.source).not.toBe(original.source);
            const media = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').flatMap(([, entries]) => entries);
            expect(media).toEqual([expect.objectContaining({path, content: Uint8Array.of(7, 17, 255).buffer, width: 0, height: 0})]);
            expect(state.events.indexOf('read:portrait.png')).toBeGreaterThan(state.events.lastIndexOf('terms:1'));
        } finally {
            compact.mockRestore();
        }
    });

    test('retains the first referencing term in a deferred missing-image diagnostic', async () => {
        const writer = new ZipWriter(new Uint8ArrayWriter(), {level: 0});
        await writer.add('index.json', new TextReader(JSON.stringify({title: 'Media test', revision: '1', format: 3})));
        await writer.add('term_bank_1.json', new TextReader(JSON.stringify([
            ['名前', 'なまえ', '', '', 0, [{type: 'image', path: 'missing.png'}], 0, ''],
            ['別名', 'べつめい', '', '', 0, [{type: 'image', path: 'missing.png'}], 1, ''],
        ])));
        await writer.add('unused.png', new Uint8ArrayReader(Uint8Array.of(0)));
        const db = database();
        const result = await run(new Uint8Array(await writer.close()).buffer, db);
        expect(result.result).toBeNull();
        expect(result.errors.some(({message}) => message === 'Could not find image at path "missing.png" for 名前 (なまえ) in Media test')).toBe(true);
        expect(db.finishBulkImport).not.toHaveBeenCalled();
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
    });

    test('bounds a large deferred image corpus and preserves every payload', async () => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
        Reflect.set(importer, '_skipImageMetadata', true);
        /** @type {import('dictionary-importer').DeferredMediaImportRequirement[]} */
        const requirements = [];
        /** @type {import('dictionary-importer').ArchiveFileMap} */
        const files = new Map();
        for (let i = 0; i < 1100; ++i) {
            const path = `image${i}.png`;
            files.set(path, {filename: path, bytes: Uint8Array.of(i >>> 8, i & 255), uncompressedSize: 2});
            requirements.push({type: 'image', source: {path}, dictionary: 'Media test', expression: 'term', reading: ''});
        }
        /** @type {number[]} */
        const batches = [];
        /** @type {import('dictionary-database').MediaDataArrayBufferContent[]} */
        const persisted = [];
        const count = await importer._importDeferredMediaRequirements(requirements, [], files, async (media, processed, total) => {
            batches.push(media.length);
            persisted.push(...media);
            expect(processed).toBe(persisted.length);
            expect(total).toBe(1100);
        });
        expect(batches).toEqual([1024, 76]);
        expect(count).toBe(1100);
        expect(persisted.map(({path}) => path)).toEqual(requirements.map(({source}) => Reflect.get(source, 'path')));
        for (let i = 0; i < persisted.length; ++i) {
            expect(new Uint8Array(persisted[i].content)).toEqual(Uint8Array.of(i >>> 8, i & 255));
        }
    });

    test('joins the next ZIP read when the preceding media write fails', async () => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
        const source = new RawZipPayloadReader(new ArrayBuffer(64));
        const nextRead = gate();
        const writeEntered = gate();
        const next = {signal: /** @type {AbortSignal|undefined} */ (void 0)};
        const readBatch = vi.spyOn(source, 'readBatch').mockImplementation(async (files, signal) => {
            if (files[0].filename === 'next.png') {
                next.signal = signal;
                await nextRead.promise;
                signal?.throwIfAborted();
            }
            return null;
        });
        vi.spyOn(importer, '_getImageMedia').mockResolvedValue({
            dictionary: 'Media test', path: 'first.png', mediaType: 'image/png', width: 0, height: 0, content: new ArrayBuffer(0),
        });
        /** @type {import('dictionary-importer').DeferredMediaImportRequirement[]} */
        const requests = ['first.png', 'next.png'].map((path) => ({
            type: 'image', source: {path}, dictionary: 'Media test', expression: 'term', reading: '',
        }));
        const files = /** @type {import('dictionary-importer').ArchiveFileMap} */ (/** @type {unknown} */ (
            new Map(requests.map(({source: {path}}) => [path, {filename: path, uncompressedSize: 3 * 1024 * 1024, compressedSize: 10}]))
        ));
        const failure = new Error('media write failure');
        const writeMedia = vi.fn(async () => {
            writeEntered.release();
            throw failure;
        });
        let settled = false;
        const pending = importer._importDeferredMediaRequirements(requests, [], files, writeMedia, source).finally(() => { settled = true; });
        const rejected = expect(pending).rejects.toBe(failure);
        await writeEntered.promise;
        try {
            expect(readBatch).toHaveBeenCalledTimes(2);
            await Promise.resolve();
            expect(next.signal?.aborted).toBe(true);
            expect(settled).toBe(false);
        } finally {
            nextRead.release();
            await rejected;
        }
        expect(writeMedia).toHaveBeenCalledOnce();
    });

    test('does not launch a third lookahead ZIP read after a synchronous writeMedia throw', async () => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
        const source = new RawZipPayloadReader(new ArrayBuffer(64));
        const readBatch = vi.spyOn(source, 'readBatch').mockResolvedValue(null);
        vi.spyOn(importer, '_getImageMedia').mockImplementation(async (_context, path) => ({
            dictionary: 'Media test', path, mediaType: 'image/png', width: 0, height: 0, content: new ArrayBuffer(0),
        }));
        /** @type {import('dictionary-importer').DeferredMediaImportRequirement[]} */
        const requests = ['first.png', 'second.png', 'third.png'].map((path) => ({
            type: 'image', source: {path}, dictionary: 'Media test', expression: 'term', reading: '',
        }));
        const files = /** @type {import('dictionary-importer').ArchiveFileMap} */ (/** @type {unknown} */ (
            new Map(requests.map(({source: {path}}) => [path, {filename: path, uncompressedSize: 3 * 1024 * 1024, compressedSize: 10}]))
        ));
        const failure = new Error('sync media write failure');
        const writeMedia = vi.fn(() => { throw failure; });
        await expect(importer._importDeferredMediaRequirements(requests, [], files, writeMedia, source)).rejects.toBe(failure);
        expect(writeMedia).toHaveBeenCalledOnce();
        expect(readBatch.mock.calls.flatMap(([batch]) => batch.map(({filename}) => filename))).toEqual(['first.png', 'second.png']);
    });

    test('_tryImportExternalPackedSourceMedia falls back on out-of-bounds ranges or non-image requirements', async () => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
        const appendMediaContentBlob = vi.fn(async () => ({offset: 0, length: 4}));
        const bulkAddExternalMediaManifestRows = vi.fn(async () => {});
        const flushMediaContentImportWrites = vi.fn(async () => {});
        const db = /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ ({
            appendMediaContentBlob,
            bulkAddExternalMediaManifestRows,
            flushMediaContentImportWrites,
        }));
        const blob = new Blob([Uint8Array.of(1, 2, 3, 4)]);
        const imageReq = /** @type {import('dictionary-importer').DeferredMediaImportRequirement} */ ({
            type: 'image', source: {path: 'a.png'}, dictionary: 'Media test', expression: 'term', reading: '',
        });
        const outOfBounds = /** @type {import('../ext/js/dictionary/source-zip-media-preparation.js').SpeculativeExternalSourceMedia} */ ({
            kind: 'external',
            blob,
            filenames: ['a.png'],
            packedOffsets: new Float64Array([2]),
            packedLengths: new Uint32Array([4]),
            uncompressedLengths: new Uint32Array([4]),
            compressionMethods: new Uint8Array([0]),
            metrics: {readMs: 0, validationMs: 0, rangeReadCount: 1, rangeReadBytes: 4, compressedBytes: 4, uncompressedBytes: 4},
        });
        expect(await importer._tryImportExternalPackedSourceMedia(db, 'Media test', outOfBounds, [imageReq])).toBeNull();

        const negativeOffset = {...outOfBounds, packedOffsets: new Float64Array([-1]), packedLengths: new Uint32Array([2])};
        expect(await importer._tryImportExternalPackedSourceMedia(db, 'Media test', negativeOffset, [imageReq])).toBeNull();

        const validCandidate = {...outOfBounds, packedOffsets: new Float64Array([0]), packedLengths: new Uint32Array([4])};
        const nonImageReq = /** @type {import('dictionary-importer').DeferredMediaImportRequirement} */ (/** @type {unknown} */ ({
            type: 'audio', source: {path: 'a.png'}, dictionary: 'Media test', expression: 'term', reading: '',
        }));
        expect(await importer._tryImportExternalPackedSourceMedia(db, 'Media test', validCandidate, [nonImageReq])).toBeNull();
        expect(appendMediaContentBlob).not.toHaveBeenCalled();
        expect(bulkAddExternalMediaManifestRows).not.toHaveBeenCalled();
    });

    test('advances progress after each persisted deferred-media batch', async () => {
        const db = database();
        state.sizeOverride = 9 * 1024 * 1024;
        const bytes = await archive({imageCount: 3});
        const progressAfterWrites = new Map();
        let now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
            now += 1000;
            return now;
        });
        try {
            const result = await run(bytes, db, {}, (data) => {
                const writeCount = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').length;
                if (!data.nextStep && data.count === 7000 && writeCount > 0) { progressAfterWrites.set(writeCount, data.index); }
            });
            expect(result.errors).toEqual([]);
            expect(result.result?.counts?.media.total).toBe(3);
            const batches = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').map(([, entries]) => entries);
            expect(batches.map((entries) => entries.length)).toEqual([1, 1, 1]);
            expect(new Set(batches.flatMap((entries) => entries.map((entry) => Reflect.get(/** @type {object} */ (entry), 'path')))).size).toBe(3);
            expect(progressAfterWrites.size).toBe(3);
            const indexes = [...progressAfterWrites.values()];
            expect(indexes[1]).toBeGreaterThan(indexes[0]);
            expect(indexes[2]).toBeGreaterThan(indexes[1]);
        } finally {
            clock.mockRestore();
        }
    });

    test('bounds deferred image bytes and stops before later reads on a batch write failure', async () => {
        state.sizeOverride = 3 * 1024 * 1024;
        const db = database();
        const failure = new Error('media batch write failed');
        db.bulkAdd.mockImplementation(async (store) => {
            if (store === 'media') { throw failure; }
        });
        const result = await run(await archive({imageCount: 8}), db);
        expect(result.result).toBeNull();
        expect(result.errors).toContain(failure);
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
        expect(db.finishBulkImport).not.toHaveBeenCalled();
        const batches = db.bulkAdd.mock.calls.filter(([store]) => store === 'media');
        expect(batches).toHaveLength(1);
        expect(state.events).not.toContain('read:image7.png');
    });

    test('deduplicates referenced paths across term banks', async () => {
        const result = await run(await archive({duplicate: true}), database());
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(1);
        expect(state.events.filter((event) => event === 'read:image0.png')).toHaveLength(1);
    });

    test('missing media aborts without publishing', async () => {
        const db = database();
        const result = await run(await archive({missing: true}), db);
        expect(result.result).toBeNull();
        expect(result.errors.length).toBeGreaterThan(0);
        expect(db.finishBulkImport).not.toHaveBeenCalled();
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
    });
    test('a prefetched read failure aborts and preserves its error', async () => {
        const failure = new Error('media read failed');
        state.readGate = async () => { throw failure; };
        const db = database();
        const result = await run(await archive(), db);
        expect(result.result).toBeNull();
        expect(result.errors).toContain(failure);
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
        expect(db.finishBulkImport).not.toHaveBeenCalled();
        expect(state.events.indexOf('archive-close')).toBeGreaterThan(state.events.indexOf('settled:image0.png'));
    });

    test('joins a started media read before closing an archive after a term write failure', async () => {
        const started = gate();
        const release = gate();
        const termFailed = gate();
        const failure = new Error('term write failed');
        state.readGate = async () => {
            started.release();
            await release.promise;
        };
        const db = database();
        db.bulkAdd.mockImplementation(async (store) => {
            if (store !== 'terms') { return; }
            await started.promise;
            termFailed.release();
            throw failure;
        });
        const operation = run(await archive(), db);
        try {
            await termFailed.promise;
            expect(state.events).not.toContain('archive-close');
            expect(db.finishBulkImport).not.toHaveBeenCalled();
        } finally {
            release.release();
        }
        const result = await operation;
        expect(result.result).toBeNull();
        expect(result.errors).toContain(failure);
        expect(state.events.indexOf('archive-close')).toBeGreaterThan(state.events.indexOf('settled:image0.png'));
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
    });

    test('cancellation drains started media and prevents publication', async () => {
        const started = gate();
        const release = gate();
        state.readGate = async () => {
            started.release();
            await release.promise;
        };
        const db = database();
        const operation = run(await archive(), db);
        try {
            await started.promise;
            state.cancelled = true;
            expect(state.events).not.toContain('archive-close');
        } finally {
            release.release();
        }
        const result = await operation;
        expect(result.result).toBeNull();
        expect(result.errors.some(({message}) => message.includes('cancelled'))).toBe(true);
        expect(db.abortBulkImport).toHaveBeenCalledOnce();
        expect(db.finishBulkImport).not.toHaveBeenCalled();
        expect(state.events.indexOf('archive-close')).toBeGreaterThan(state.events.indexOf('settled:image0.png'));
        expect(state.events).not.toContain('read:image1.png');
    });

    test('preserves both media failure and term failure before resource disposal', async () => {
        const started = gate();
        const release = gate();
        const termFailed = gate();
        const mediaFailure = new Error('concurrent media failure');
        const termFailure = new Error('concurrent term failure');
        state.readGate = async () => {
            started.release();
            await release.promise;
            throw mediaFailure;
        };
        const db = database();
        db.bulkAdd.mockImplementation(async (store) => {
            if (store !== 'terms') { return; }
            await started.promise;
            termFailed.release();
            throw termFailure;
        });
        const operation = run(await archive(), db);
        try {
            await termFailed.promise;
            expect(state.events).not.toContain('archive-close');
        } finally {
            release.release();
        }
        const result = await operation;
        expect(result.result).toBeNull();
        expect(result.errors).toEqual(expect.arrayContaining([mediaFailure, termFailure]));
        expect(db.finishBulkImport).not.toHaveBeenCalled();
        expect(state.events.indexOf('archive-close')).toBeGreaterThan(state.events.indexOf('settled:image0.png'));
    });

    test('bounds cumulative admitted bytes rather than only individual image sizes', async () => {
        state.sizeOverride = 3 * 1024 * 1024;
        const result = await run(await archive(), database());
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(2);
        expect(state.events.indexOf('read:image0.png')).toBeLessThan(state.events.lastIndexOf('terms:1'));
        expect(state.events.indexOf('read:image1.png')).toBeGreaterThan(state.events.lastIndexOf('terms:1'));
    });

    test('keeps metadata decoding on the existing eager path', async () => {
        const db = database();
        const result = await run(await archive(), db, {skipImageMetadata: false});
        expect(result.errors).toEqual([]);
        expect(state.events.indexOf('media:1')).toBeLessThan(state.events.indexOf('terms:1'));
        const media = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').flatMap(([, entries]) => entries);
        for (const entry of media) { expect(entry).toMatchObject({width: 100, height: 100}); }
    });

    test.each([true, false])('persists an image shared by eager requirements in the same bank (disableWasm=%s)', async (disableTermBankWasmFastPath) => {
        const writer = new ZipWriter(new Uint8ArrayWriter(), {level: 0});
        await writer.add('index.json', new TextReader(JSON.stringify({title: 'Media test', revision: '1', format: 3})));
        await writer.add('term_bank_1.json', new TextReader(JSON.stringify([
            ['first', '', '', '', 0, [{type: 'image', path: 'shared.png', width: 40}], 0, ''],
            ['second', '', '', '', 0, [{type: 'structured-content', content: {tag: 'img', path: 'shared.png', height: 60, border: '1px solid'}}], 1, ''],
            ['third', '', '', '', 0, [{type: 'image', path: 'shared.png', title: 'third target'}], 2, ''],
        ])));
        const content = Uint8Array.of(0, 17, 255);
        await writer.add('shared.png', new Uint8ArrayReader(content));
        const db = database();
        const result = await run(new Uint8Array(await writer.close()).buffer, db, {skipImageMetadata: false, disableTermBankWasmFastPath});
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(1);
        const media = db.bulkAdd.mock.calls.filter(([store]) => store === 'media').flatMap(([, entries]) => entries);
        expect(media).toEqual([expect.objectContaining({path: 'shared.png', content: content.buffer, width: 100, height: 100})]);
        expect(state.events.filter((event) => event === 'read:shared.png')).toHaveLength(1);
        const terms = db.bulkAdd.mock.calls.filter(([store]) => store === 'terms').flatMap(([, entries]) => entries);
        expect(terms).toEqual([
            expect.objectContaining({expression: 'first', glossary: [expect.objectContaining({path: 'shared.png', width: 100, height: 100, preferredWidth: 40})]}),
            expect.objectContaining({expression: 'second', glossary: [expect.objectContaining({content: expect.objectContaining({path: 'shared.png', width: 100, height: 100, preferredHeight: 60, border: '1px solid'})})]}),
            expect.objectContaining({expression: 'third', glossary: [expect.objectContaining({path: 'shared.png', width: 100, height: 100, title: 'third target'})]}),
        ]);
    });

    test('does not load media when media import is disabled', async () => {
        const result = await run(await archive(), database(), {skipMediaImport: true});
        expect(result.errors).toEqual([]);
        expect(result.result?.counts?.media.total).toBe(0);
        expect(state.events.some((event) => event.startsWith('read:'))).toBe(false);
    });

    test('_writeExternalMediaRows does not insert SQLite rows if import aborts while OPFS append is in flight', async () => {
        let aborted = false;
        const appendMediaContentBytes = vi.fn(async () => {
            aborted = true;
            return {offset: 64, length: 4};
        });
        const bulkAddExternalMediaRows = vi.fn(async () => {});
        const importer = new DictionaryImporter(/** @type {import('../ext/js/dictionary/dictionary-importer-media-loader.js').DictionaryImporterMediaLoader} */ ({}));
        const mockDb = /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ ({
            appendMediaContentBytes,
            bulkAddExternalMediaRows,
        }));
        const wrote = await importer._writeExternalMediaRows(
            mockDb,
            [{dictionary: 'Dict', path: 'img/a.png', mediaType: 'image/png', width: 0, height: 0, bytes: new Uint8Array([1, 2, 3, 4])}],
            () => aborted,
        );
        expect(wrote).toBe(false);
        expect(appendMediaContentBytes).toHaveBeenCalledOnce();
        expect(bulkAddExternalMediaRows).not.toHaveBeenCalled();
    });
});
