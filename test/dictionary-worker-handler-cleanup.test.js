/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {describe, expect, test, vi} from 'vitest';
import {log} from '../ext/js/core/log.js';
import {DictionaryImporter} from '../ext/js/dictionary/dictionary-importer.js';
import {DictionaryWorkerHandler} from '../ext/js/dictionary/dictionary-worker-handler.js';

describe('DictionaryWorkerHandler transient update cleanup', () => {
    test.each(['before-import', 'new-owner', 'wrong-token', 'missing-source', 'owned', 'success'])('replacement uses only the generation returned by its own import (%s)', async (scenario) => {
        const handler = new DictionaryWorkerHandler();
        const title = 'Book [update-staging token]';
        const sourceTitle = ' New book ';
        const original = new Error('Import failed');
        const details = {dictionaryTitleOverride: title, replacementDictionaryTitle: 'Book', updateSessionToken: 'token', expectedGenerationId: 'old'};
        const result = /** @type {import('dictionary-importer').Summary} */ ({
            title,
            sourceTitle: scenario === 'missing-source' ? void 0 : sourceTitle,
            transientUpdateStage: 'update-staging',
            updateSessionToken: scenario === 'wrong-token' ? 'other' : 'token',
            storageGenerationId: 'created',
            importSuccess: true,
        });
        const database = {
            isPrepared: () => true,
            usesFallbackStorage: () => false,
            getDictionaryInfo: async () => [{...result, storageGenerationId: scenario === 'new-owner' ? 'new' : 'created'}],
            replaceDictionaryTitle: vi.fn(),
            deleteDictionary: vi.fn(),
            cleanupTransientTermRecordShards: vi.fn(),
            close: vi.fn(),
        };
        if (scenario !== 'success') { database.replaceDictionaryTitle.mockRejectedValue(original); }
        Reflect.set(handler, '_getPreparedDictionaryDatabase', async () => database);
        const importer = vi.spyOn(DictionaryImporter.prototype, 'importDictionary');
        try {
            if (scenario === 'before-import') {
                importer.mockRejectedValue(original);
            } else {
                importer.mockResolvedValue({result, errors: []});
            }
            const operation = handler._importDictionary({details, archiveContent: new ArrayBuffer(0)}, vi.fn());
            if (scenario === 'success') {
                const response = await operation;
                const receipt = {title: sourceTitle, sourceTitle, replacedDictionaryTitle: 'Book', storageGenerationId: 'created', updateSessionToken: 'token', importSuccess: true};
                expect(response.result).toEqual(receipt);
                expect(database.replaceDictionaryTitle).toHaveBeenCalledExactlyOnceWith(title, sourceTitle, receipt, 'Book', 'old');
            } else if (scenario === 'wrong-token' || scenario === 'missing-source') {
                await expect(operation).rejects.toThrow(/invalid dictionary replacement/i);
                expect(database.replaceDictionaryTitle).not.toHaveBeenCalled();
            } else {
                await expect(operation).rejects.toBe(original);
            }
            if (scenario === 'owned') {
                expect(database.deleteDictionary).toHaveBeenCalledExactlyOnceWith(title, 1000, expect.any(Function), 'created');
            } else {
                expect(database.deleteDictionary).not.toHaveBeenCalled();
                expect(database.cleanupTransientTermRecordShards).not.toHaveBeenCalled();
            }
            expect(database.close).toHaveBeenCalledOnce();
        } finally {
            importer.mockRestore();
        }
    });

    test('preserves an authoritative replaced generation for startup recovery', async () => {
        const handler = new DictionaryWorkerHandler();
        const title = 'JMdict [replaced update-token]';
        const database = {
            getDictionaryInfo: vi.fn(async () => [{
                title,
                updateSessionToken: 'update-token',
                transientUpdateStage: 'replaced',
            }]),
            deleteDictionary: vi.fn(async () => {}),
            cleanupTransientTermRecordShards: vi.fn(),
        };

        await Reflect.get(handler, '_cleanupTransientReplacementTitles').call(
            handler,
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            'JMdict [update-staging update-token]',
            'absent',
        );

        expect(database.deleteDictionary).not.toHaveBeenCalled();
        expect(database.cleanupTransientTermRecordShards).not.toHaveBeenCalled();
    });

    test('preserves record shards when deleting installed metadata fails', async () => {
        const handler = new DictionaryWorkerHandler();
        const title = 'JMdict [update-staging update-token]';
        const database = {
            getDictionaryInfo: vi.fn(async () => [{title, updateSessionToken: 'update-token', transientUpdateStage: 'update-staging'}]),
            deleteDictionary: vi.fn().mockRejectedValue(new Error('database is busy')),
            cleanupTransientTermRecordShards: vi.fn(),
        };

        await Reflect.get(handler, '_cleanupTransientReplacementTitles').call(
            handler,
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            title,
            title,
        );

        expect(database.deleteDictionary).toHaveBeenCalledWith(title, 1000, expect.any(Function), title);
        expect(database.cleanupTransientTermRecordShards).not.toHaveBeenCalled();
    });

    test('cleans record shards after installed metadata is deleted', async () => {
        const handler = new DictionaryWorkerHandler();
        const title = 'JMdict [update-staging update-token]';
        /** @type {((dictionaryName: string) => boolean)|undefined} */
        let shardPredicate;
        const database = {
            getDictionaryInfo: vi.fn(async () => [{title, updateSessionToken: 'update-token', transientUpdateStage: 'update-staging'}]),
            deleteDictionary: vi.fn(async () => {}),
            cleanupTransientTermRecordShards: vi.fn(async (predicate) => {
                shardPredicate = predicate;
                return [];
            }),
        };

        await Reflect.get(handler, '_cleanupTransientReplacementTitles').call(
            handler,
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            title,
            title,
        );

        expect(shardPredicate?.(title)).toBe(true);
    });
});

describe('DictionaryWorkerHandler import database cleanup', () => {
    test.each([false, true])('a committed standalone import survives database close failure; logger fails=%s', async (loggerFails) => {
        const handler = new DictionaryWorkerHandler();
        const database = {
            isPrepared: vi.fn(() => true),
            usesFallbackStorage: vi.fn(() => false),
            getOpenStorageDiagnostics: vi.fn(() => ({})),
            close: vi.fn().mockRejectedValue(new Error('close failed')),
        };
        const prepare = vi.spyOn(handler, '_getPreparedDictionaryDatabase').mockResolvedValue(
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
        );
        const summary = /** @type {import('dictionary-importer').Summary} */ ({title: 'Fixture', storageGenerationId: 'generation'});
        const importer = vi.spyOn(DictionaryImporter.prototype, 'importDictionary').mockResolvedValue({
            result: summary, errors: [], outcome: {status: 'published', generationId: 'generation'},
        });
        const logged = vi.spyOn(log, 'error').mockImplementation(() => {
            if (loggerFails) { throw new Error('logger failed'); }
        });
        try {
            const result = await handler._importDictionary({details: {}, archiveContent: new ArrayBuffer(0)}, vi.fn());
            expect(result).toMatchObject({result: summary, errors: [], outcome: {status: 'published', generationId: 'generation', warnings: ['close failed']}});
            expect(database.close).toHaveBeenCalledOnce();
            expect(importer).toHaveBeenCalledOnce();
        } finally {
            prepare.mockRestore();
            importer.mockRestore();
            logged.mockRestore();
        }
    });

    test('keeps a successful non-final import session open', async () => {
        const handler = new DictionaryWorkerHandler();
        const database = {
            isPrepared: vi.fn(() => true),
            close: vi.fn(async () => {}),
        };
        Reflect.set(handler, '_importSessionDictionaryDatabase', database);

        await expect(Reflect.get(handler, '_closeDictionaryDatabaseAfterImport').call(
            handler,
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            true,
            false,
            null,
        )).resolves.toBeUndefined();

        expect(database.close).not.toHaveBeenCalled();
        expect(Reflect.get(handler, '_importSessionDictionaryDatabase')).toBe(database);
    });

    test('closes and clears a failed non-final import session', async () => {
        const handler = new DictionaryWorkerHandler();
        const importError = new Error('import failed');
        const database = {
            isPrepared: vi.fn(() => true),
            close: vi.fn(async () => {}),
        };
        Reflect.set(handler, '_importSessionDictionaryDatabase', database);

        await expect(Reflect.get(handler, '_closeDictionaryDatabaseAfterImport').call(
            handler,
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            true,
            false,
            importError,
        )).resolves.toBeUndefined();

        expect(database.close).toHaveBeenCalledOnce();
        expect(Reflect.get(handler, '_importSessionDictionaryDatabase')).toBeNull();
    });

    test('preserves the import error and logs both failures when session close fails', async () => {
        const handler = new DictionaryWorkerHandler();
        const importError = new Error('import failed');
        const closeError = new Error('close failed');
        const database = {
            isPrepared: vi.fn(() => true),
            close: vi.fn().mockRejectedValue(closeError),
        };
        Reflect.set(handler, '_importSessionDictionaryDatabase', database);
        const logError = vi.spyOn(log, 'error').mockImplementation(() => {});

        try {
            await expect(Reflect.get(handler, '_closeDictionaryDatabaseAfterImport').call(
                handler,
                /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
                true,
                false,
                importError,
            )).resolves.toBeUndefined();

            expect(logError).toHaveBeenCalledOnce();
            const aggregateError = /** @type {unknown} */ (logError.mock.calls[0]?.[0]);
            expect(aggregateError).toBeInstanceOf(AggregateError);
            if (!(aggregateError instanceof AggregateError)) { throw new Error('Expected an AggregateError'); }
            expect(aggregateError.errors).toStrictEqual([importError, closeError]);
            expect(Reflect.get(handler, '_importSessionDictionaryDatabase')).toBeNull();
        } finally {
            logError.mockRestore();
        }
    });

    test('does not reuse a database from a failed import session', async () => {
        const handler = new DictionaryWorkerHandler();
        const failedDatabase = {
            isPrepared: vi.fn(() => true),
            close: vi.fn(async () => {}),
            usesFallbackStorage: vi.fn(() => {
                throw new Error('failed session was reused');
            }),
        };
        const replacementDatabase = {
            usesFallbackStorage: vi.fn(() => true),
            getOpenStorageDiagnostics: vi.fn(() => ({opfsVfsPtr: 0})),
            isPrepared: vi.fn(() => true),
            close: vi.fn(async () => {}),
        };
        Reflect.set(handler, '_importSessionDictionaryDatabase', failedDatabase);

        await Reflect.get(handler, '_closeDictionaryDatabaseAfterImport').call(
            handler,
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (failedDatabase)),
            true,
            false,
            new Error('import failed'),
        );
        const getPreparedDictionaryDatabase = vi.spyOn(
            /** @type {import('../ext/js/dictionary/dictionary-worker-handler.js').DictionaryWorkerHandler & {_getPreparedDictionaryDatabase: () => Promise<import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase>}} */ (handler),
            '_getPreparedDictionaryDatabase',
        ).mockResolvedValue(/** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (replacementDatabase)));

        await expect(Reflect.get(handler, '_importDictionary').call(
            handler,
            {
                details: /** @type {import('dictionary-importer').ImportDetails} */ ({useImportSession: true}),
                archiveContent: new ArrayBuffer(0),
            },
            vi.fn(),
        )).rejects.toThrow(/OPFS is required/);

        expect(getPreparedDictionaryDatabase).toHaveBeenCalledOnce();
        expect(failedDatabase.usesFallbackStorage).not.toHaveBeenCalled();
        expect(replacementDatabase.close).toHaveBeenCalledOnce();
    });

    test('reports database close failure after a successful import', async () => {
        const handler = new DictionaryWorkerHandler();
        const closeError = new Error('close failed');
        const database = {
            isPrepared: vi.fn(() => true),
            close: vi.fn().mockRejectedValue(closeError),
        };

        await expect(Reflect.get(handler, '_closeDictionaryDatabaseAfterImport').call(
            handler,
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            false,
            false,
            null,
        )).rejects.toBe(closeError);
    });

    test('clears a finalized import session even when close fails', async () => {
        const handler = new DictionaryWorkerHandler();
        const closeError = new Error('close failed');
        const database = {
            isPrepared: vi.fn(() => true),
            close: vi.fn().mockRejectedValue(closeError),
        };
        Reflect.set(handler, '_importSessionDictionaryDatabase', database);

        await expect(Reflect.get(handler, '_closeDictionaryDatabaseAfterImport').call(
            handler,
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            true,
            true,
            null,
        )).rejects.toBe(closeError);
        expect(Reflect.get(handler, '_importSessionDictionaryDatabase')).toBeNull();
    });

    test('closes and clears an import-session database when OPFS is unavailable', async () => {
        const handler = new DictionaryWorkerHandler();
        const database = {
            usesFallbackStorage: vi.fn(() => true),
            getOpenStorageDiagnostics: vi.fn(() => ({opfsVfsPtr: 0})),
            isPrepared: vi.fn(() => true),
            close: vi.fn(async () => {}),
        };
        Reflect.set(handler, '_importSessionDictionaryDatabase', database);

        await expect(Reflect.get(handler, '_importDictionary').call(
            handler,
            {
                details: /** @type {import('dictionary-importer').ImportDetails} */ ({useImportSession: true}),
                archiveContent: new ArrayBuffer(0),
            },
            vi.fn(),
        )).rejects.toThrow(/OPFS is required/);

        expect(database.close).toHaveBeenCalledOnce();
        expect(Reflect.get(handler, '_importSessionDictionaryDatabase')).toBeNull();
    });
});


describe('DictionaryWorkerHandler exact cleanup identity', () => {
    test('failed cleanup preserves literal titles, unrelated staging rows and published storage using a prior staging name', async () => {
        const handler = new DictionaryWorkerHandler();
        const title = 'Book [update-staging id]';
        const other = 'Other [update-staging id]';
        const database = {
            getDictionaryInfo: vi.fn(async () => [
                {title},
                {title: other, updateSessionToken: 'id', transientUpdateStage: 'update-staging'},
                {title: 'Renamed', termRecordStorageName: 'Published [update-staging id]'},
            ]),
            deleteDictionary: vi.fn(async () => {}),
            cleanupTransientTermRecordShards: vi.fn(async (predicate) => {
                for (const name of [title, other, 'Published [update-staging id]']) { expect(predicate(name)).toBe(false); }
                return [];
            }),
        };
        await handler._cleanupTransientReplacementTitles(
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            title,
            title,
        );
        expect(database.deleteDictionary).not.toHaveBeenCalled();
    });

    test('a committed rename can still own storage under the exact staging name', async () => {
        const handler = new DictionaryWorkerHandler();
        const title = 'Book [update-staging id]';
        const database = {
            getDictionaryInfo: vi.fn(async () => [{title: 'Renamed', termRecordStorageName: title}]),
            deleteDictionary: vi.fn(),
            cleanupTransientTermRecordShards: vi.fn(),
        };
        await handler._cleanupTransientReplacementTitles(
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            title,
            title,
        );
        expect(database.deleteDictionary).not.toHaveBeenCalled();
        expect(database.cleanupTransientTermRecordShards).not.toHaveBeenCalled();
    });

    test('does not trim persisted names when deleting transient metadata or selecting its shards', async () => {
        const handler = new DictionaryWorkerHandler();
        const title = ' \ufeffJMdict [update-staging identity-token]';
        const sibling = title.trim();
        let predicate = (/** @type {string} */ _name) => false;
        const database = {
            getDictionaryInfo: vi.fn(async () => [{title, storageGenerationId: 'staging-generation', updateSessionToken: 'identity-token', transientUpdateStage: 'update-staging'}, {title: sibling, updateSessionToken: 'identity-token', transientUpdateStage: 'update-staging'}]),
            deleteDictionary: vi.fn(async (name) => {
                if (name !== title) { throw new Error('wrong identity'); }
            }),
            cleanupTransientTermRecordShards: vi.fn(async (callback) => { predicate = callback; return []; }),
        };
        await handler._cleanupTransientReplacementTitles(
            /** @type {import('../ext/js/dictionary/dictionary-database.js').DictionaryDatabase} */ (/** @type {unknown} */ (database)),
            title,
            'staging-generation',
        );
        expect(database.deleteDictionary).toHaveBeenCalledExactlyOnceWith(title, 1000, expect.any(Function), 'staging-generation');
        expect(predicate(title)).toBe(true);
        // A differently spelled installed dictionary must never inherit permission to delete.
        expect(predicate(sibling)).toBe(false);
    });
});
