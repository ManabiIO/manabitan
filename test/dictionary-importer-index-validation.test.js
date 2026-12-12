/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {afterEach, describe, expect, test, vi} from 'vitest';
import {DictionaryImporter} from '../ext/js/dictionary/dictionary-importer.js';
import {TextWriter, Uint8ArrayWriter} from '../ext/lib/zip.js';
import {DictionaryImporterMediaLoader} from './mocks/dictionary-importer-media-loader.js';

function createTextWriter() {
    return /** @type {import('@zip.js/zip.js').TextWriter} */ (/** @type {unknown} */ (new TextWriter()));
}

function createUint8ArrayWriter() {
    return /** @type {import('@zip.js/zip.js').Uint8ArrayWriter} */ (/** @type {unknown} */ (new Uint8ArrayWriter()));
}

afterEach(() => {
    vi.restoreAllMocks();
});

/**
 * @param {unknown} index
 * @returns {Promise<import('dictionary-data').Index>}
 */
async function readIndex(index) {
    const importer = new DictionaryImporter(new DictionaryImporterMediaLoader(), () => {});
    vi.spyOn(importer, '_getData').mockResolvedValue(JSON.stringify(index));
    const fileMap = new Map([
        ['index.json', /** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ ({}))],
    ]);
    return await importer._readAndValidateIndex(fileMap);
}

describe('DictionaryImporter index runtime validation', () => {
    test.each([
        ['26.9.0.0', '26.10', false],
        ['26.10.0.0', '26.9', true],
        ['26.10', '026.010.0.0', true],
        ['26.10', '26.10.0.1', false],
        ['26.10', '26.10.0.0', true],
        ['26.9007199254740992.0', '26.9007199254740993', false],
        ['0.0.0.0', '99.0', true],
    ])('checks extension version %s against minimum %s', async (yomitanVersion, minimumYomitanVersion, compatible) => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader(), () => {});
        const index = await readIndex({title: 'Book', revision: '1', format: 3, minimumYomitanVersion});
        const details = /** @type {import('dictionary-importer').SummaryDetails} */ ({yomitanVersion});
        const create = () => importer._createSummary('Book', 3, index, details);
        if (compatible) {
            expect(create().minimumYomitanVersion).toBe(minimumYomitanVersion);
        } else {
            expect(create).toThrow('Dictionary is incompatible');
        }
    });

    test.each([
        [0, false],
        [64 * 1024, false],
        [64 * 1024 + 1, true],
        [-1, true],
        [1.5, true],
        [Number.NaN, true],
        [Number.POSITIVE_INFINITY, true],
        [undefined, true],
    ])('bounds inline text reads without changing binary read policy (size %s)', async (uncompressedSize, expectedWorkers) => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader(), () => {});
        const getData = vi.fn().mockResolvedValue(JSON.stringify({title: 'Dictionary', revision: '1', format: 3}));
        const entry = /** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ ({
            filename: 'index.json',
            uncompressedSize,
            compressedSize: 1024,
            getData,
        }));
        await importer._readAndValidateIndex(new Map([['index.json', entry]]));
        expect(getData).toHaveBeenLastCalledWith(expect.anything(), {useWebWorkers: expectedWorkers, checkSignature: true});

        // Media and binary bank reads keep the existing worker policy.
        await importer._getData(entry, createUint8ArrayWriter());
        expect(getData).toHaveBeenLastCalledWith(expect.anything(), {useWebWorkers: true, checkSignature: true});
    });

    test('does not inspect sizes for binary reads or disabled workers', async () => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader(), () => {});
        const getData = vi.fn().mockResolvedValue('[]');
        const entry = /** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ ({
            filename: 'media.bin',
            get uncompressedSize() { throw new Error('Unexpected size read'); },
            get compressedSize() { throw new Error('Unexpected size read'); },
            getData,
        }));
        await importer._getData(entry, createUint8ArrayWriter());
        expect(getData).toHaveBeenLastCalledWith(expect.anything(), {useWebWorkers: true, checkSignature: true});

        importer._zipUseWebWorkers = false;
        await importer._getData(entry, createTextWriter());
        expect(getData).toHaveBeenLastCalledWith(expect.anything(), {useWebWorkers: false, checkSignature: true});
    });

    test('keeps bounded tag reads inline without changing configured worker policy', async () => {
        const importer = new DictionaryImporter(new DictionaryImporterMediaLoader(), () => {});
        const getData = vi.fn().mockResolvedValue('[]');
        const entry = /** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ ({
            filename: 'tag_bank_1.json',
            uncompressedSize: 64 * 1024,
            compressedSize: 64 * 1024,
            getData,
        }));
        await importer._getData(entry, createTextWriter());
        expect(getData).toHaveBeenLastCalledWith(expect.anything(), {useWebWorkers: false, checkSignature: true});
        expect(importer._zipUseWebWorkers).toBe(true);

        importer._zipUseWebWorkers = false;
        await importer._getData(entry, createUint8ArrayWriter());
        expect(getData).toHaveBeenLastCalledWith(expect.anything(), {useWebWorkers: false, checkSignature: true});
    });

    test.each([64 * 1024 + 1, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined])(
        'keeps oversized or unknown compressed index input off the coordinator (%s)',
        async (compressedSize) => {
            const importer = new DictionaryImporter(new DictionaryImporterMediaLoader(), () => {});
            const getData = vi.fn().mockResolvedValue(JSON.stringify({title: 'Dictionary', revision: '1', format: 3}));
            const entry = /** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ ({
                filename: 'index.json',
                uncompressedSize: 1024,
                compressedSize,
                getData,
            }));
            await importer._readAndValidateIndex(new Map([['index.json', entry]]));
            expect(getData).toHaveBeenCalledWith(expect.anything(), {useWebWorkers: true, checkSignature: true});
        },
    );

    test.each([
        [{title: ['Dictionary'], revision: '1', format: 3}, 'title'],
        [{title: 'Dictionary', revision: 1, format: 3}, 'revision'],
        [{title: 'Dictionary', revision: '1', format: '3'}, 'format'],
        [{title: 'Dictionary', revision: '1'}, 'version'],
        [{title: 'Dictionary', revision: '1', format: 3, sequenced: 1}, 'sequenced'],
        [{title: 'Dictionary', revision: '1', format: 3, frequencyMode: 'other'}, 'frequency mode'],
        [{title: 'Dictionary', revision: '1', format: 3, sourceLanguage: 'EN'}, 'language'],
        [{title: 'Dictionary', revision: '1', format: 3, isUpdatable: false}, 'isUpdatable'],
        [{title: 'Dictionary', revision: '1', format: 3, isUpdatable: true, indexUrl: 'https://example.com/index.json'}, 'update URLs'],
        [{title: 'Dictionary', revision: '1', format: 3, tagMeta: {common: null}}, 'tag metadata object'],
        [{title: 'Dictionary', revision: '1', format: 3, tagMeta: {common: {order: '1'}}}, 'tag metadata fields'],
        [{title: 'Dictionary', revision: '1', format: 3, tagMeta: {common: {unknown: 1}}}, 'tag metadata extra fields'],
    ])('rejects malformed index metadata: %s (%s)', async (index, _label) => {
        await expect(readIndex(index)).rejects.toThrow('Invalid dictionary index');
    });

    test.each([
        {
            title: 'Dictionary',
            revision: '1',
            format: 3,
            sequenced: true,
            frequencyMode: 'rank-based',
            sourceLanguage: 'ja',
            targetLanguage: 'eng',
            tagMeta: {
                common: {
                    category: 'frequency',
                    order: 1,
                    notes: 'common',
                    score: 2,
                },
            },
        },
        {
            title: 'Legacy',
            revision: '2026-09',
            version: 1,
        },
    ])('accepts schema-conforming supported index metadata', async (index) => {
        await expect(readIndex(index)).resolves.toMatchObject({
            title: index.title,
            revision: index.revision,
            version: index.format ?? index.version,
        });
    });

    test('keeps unsupported but schema-valid version reporting distinct', async () => {
        await expect(readIndex({
            title: 'Version two',
            revision: '1',
            format: 2,
        })).rejects.toThrow('Unsupported dictionary format version: 2');
    });
});
