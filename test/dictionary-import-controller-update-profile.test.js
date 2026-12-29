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

import {afterEach, describe, expect, test, vi} from 'vitest';
import {DictionaryImportController} from '../ext/js/pages/settings/dictionary-import-controller.js';

/**
 * @returns {DictionaryImportController}
 */
function createControllerForInternalTests() {
    return /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
}

/**
 * @param {string} name
 * @returns {Function}
 */
function getDictionaryImportControllerMethod(name) {
    const method = /** @type {unknown} */ (Reflect.get(DictionaryImportController.prototype, name));
    if (typeof method !== 'function') {
        throw new Error(`Expected DictionaryImportController.${name} to be a function`);
    }
    return method;
}

describe('DictionaryImportController staged update profile rewrites', () => {
    const importDictionaryFromZip = /** @type {(this: DictionaryImportController, file: File, profilesDictionarySettings: import('settings-controller').ProfilesDictionarySettings, importDetails: import('dictionary-importer').ImportDetails, useImportSession: boolean, finalizeImportSession: boolean, onProgress: import('dictionary-worker').ImportProgressCallback) => Promise<{errors: Error[], importedTitle: string|null}>} */ (getDictionaryImportControllerMethod('_importDictionaryFromZip'));
    const getImportPerformanceFlags = /** @type {(this: DictionaryImportController) => {skipMediaImport: boolean, mediaResolutionConcurrency: number, zipUseWebWorkers: boolean|null, termContentBlockTargetBytes: number|null}} */ (getDictionaryImportControllerMethod('_getImportPerformanceFlags'));
    const runImportWithWatchdog = /** @type {(this: DictionaryImportController, importPromise: Promise<void>, label: string, progressTracker?: {lastActivityTime: number, lastForwardProgressTime: number}|null) => Promise<void>} */ (getDictionaryImportControllerMethod('_runImportWithWatchdog'));
    const finalizeImportedDictionaryResult = /** @type {(this: DictionaryImportController, context: Record<string, unknown>) => Promise<{errors: Error[], importedTitle: string|null}>} */ (getDictionaryImportControllerMethod('_finalizeImportedDictionaryResult'));
    const finalizeDeferredImportedDictionaries = /** @type {(this: DictionaryImportController, contexts: Record<string, unknown>[], importRunGeneration: number) => Promise<{errors: Error[], importedTitles: string[]}>} */ (getDictionaryImportControllerMethod('_finalizeDeferredImportedDictionaries'));
    const verifyImportedDictionaryVisible = /** @type {(this: DictionaryImportController, dictionaryTitle: string, requireEnabledForActiveProfile: boolean) => Promise<void>} */ (getDictionaryImportControllerMethod('_verifyImportedDictionaryVisible'));
    const signalImportSessionCompletion = /** @type {(this: DictionaryImportController, details: {importRunGeneration: number, importRunCurrent: boolean, errorCount: number, importedTitles: string[]}) => void} */ (getDictionaryImportControllerMethod('_signalImportSessionCompletion'));
    const readAllDirectoryEntries = /** @type {(this: DictionaryImportController, directoryReader: FileSystemDirectoryReader) => Promise<FileSystemEntry[]>} */ (getDictionaryImportControllerMethod('_readAllDirectoryEntries'));
    const onFileDrop = /** @type {(this: DictionaryImportController, event: DragEvent) => Promise<void>} */ (getDictionaryImportControllerMethod('_onFileDrop'));

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        Reflect.deleteProperty(globalThis, 'manabitanImportPerformanceFlags');
        Reflect.deleteProperty(globalThis, '__manabitanImportCompletionSignalEnabled');
        Reflect.deleteProperty(globalThis, '__manabitanImportCompletionSequence');
        Reflect.deleteProperty(globalThis, '__manabitanLastImportCompletion');
    });

    test('uses the profiled media concurrency default and clamps debug overrides', () => {
        const controller = createControllerForInternalTests();

        expect(getImportPerformanceFlags.call(controller).mediaResolutionConcurrency).toBe(16);
        expect(getImportPerformanceFlags.call(controller).skipMediaImport).toBe(false);
        expect(getImportPerformanceFlags.call(controller).zipUseWebWorkers).toBeNull();
        expect(getImportPerformanceFlags.call(controller).termContentBlockTargetBytes).toBeNull();

        Reflect.set(globalThis, 'manabitanImportPerformanceFlags', {
            mediaResolutionConcurrency: 100,
            skipMediaImport: true,
            zipUseWebWorkers: false,
            termContentBlockTargetBytes: Number.MAX_SAFE_INTEGER,
        });
        expect(getImportPerformanceFlags.call(controller).mediaResolutionConcurrency).toBe(32);
        expect(getImportPerformanceFlags.call(controller).skipMediaImport).toBe(true);
        expect(getImportPerformanceFlags.call(controller).zipUseWebWorkers).toBe(false);
        expect(getImportPerformanceFlags.call(controller).termContentBlockTargetBytes).toBe(16 * 1024 * 1024);

        Reflect.set(globalThis, 'manabitanImportPerformanceFlags', {zipUseWebWorkers: true});
        expect(getImportPerformanceFlags.call(controller).zipUseWebWorkers).toBe(true);
    });

    test('counts dropped entries once across batches, including the parent folder', async () => {
        const controller = createControllerForInternalTests();
        const entry = {isFile: true, name: 'book.zip'};
        const items = (/** @type {number} */ count) => {
            const batches = [Array.from({length: 500}, () => entry), Array.from({length: count - 500}, () => entry), []];
            const reader = {readEntries: (/** @type {Function} */ success) => success(batches.shift())};
            return /** @type {DataTransferItemList} */ (/** @type {unknown} */ ([
                {webkitGetAsEntry: () => ({isDirectory: true, createReader: () => reader})},
            ]));
        };
        await expect(controller._getAllFileEntries(items(999))).resolves.toHaveLength(999);
        await expect(controller._getAllFileEntries(items(1000))).rejects.toThrow('item count');
    });

    function createDropController() {
        const controller = createControllerForInternalTests();
        vi.stubGlobal('document', {querySelectorAll: () => []});
        Reflect.set(controller, '_activeImportRunGeneration', 0);
        return controller;
    }

    test('a drop keeps identically named files from separate directories paired by entry path', async () => {
        const controller = createDropController();
        const files = ['a/Book.mdx', 'b/Book.mdd', 'b/Book.mdx', 'a/Book.mdd'].map((path) => {
            const file = new File([path], path.slice(2));
            return {file, entry: {isFile: true, name: file.name, fullPath: path, file: (/** @type {Function} */ resolve) => resolve(file)}};
        });
        const imported = vi.fn();
        Object.assign(controller, {
            _importFileDrop: {classList: {remove: vi.fn()}},
            _importModal: {setVisible: vi.fn()},
            _showErrors: vi.fn(),
            _importDictionaries: async (/** @type {AsyncGenerator} */ sources) => {
                for await (const source of sources) { imported(source); }
            },
        });
        const items = files.map(({entry}) => ({webkitGetAsEntry: () => entry}));
        await controller._onFileDrop(/** @type {DragEvent} */ (/** @type {unknown} */ ({preventDefault: vi.fn(), dataTransfer: {items}})));
        await vi.waitFor(() => expect(imported).toHaveBeenCalledTimes(2), {timeout: 300});
        expect(imported.mock.calls[0][0].mdxFile).toBe(files[0].file);
        expect(imported.mock.calls[0][0].mddFiles[0]).toBe(files[3].file);
        expect(imported.mock.calls[1][0].mdxFile).toBe(files[2].file);
        expect(imported.mock.calls[1][0].mddFiles[0]).toBe(files[1].file);
    });

    test('a failed drop read cannot reassign the unreadable dictionary’s exact resources as a volume', async () => {
        const controller = createDropController();
        const showErrors = vi.fn();
        const importFiles = vi.fn(async () => {});
        Object.assign(controller, {
            _importFileDrop: {classList: {remove: vi.fn()}},
            _importModal: {setVisible: vi.fn()},
            _showErrors: showErrors,
            importFiles,
        });
        const items = ['Book.mdx', 'Book.1.mdd', 'Book.1.mdx'].map((name) => ({
            webkitGetAsEntry: () => ({
                isFile: true,
                name,
                fullPath: `/set/${name}`,
                file: (/** @type {(file: File) => void} */ resolve, /** @type {(reason: Error) => void} */ reject) => {
                    if (name === 'Book.1.mdx') {
                        reject(new Error('File unavailable'));
                        return;
                    }
                    resolve(new File(['fixture'], name));
                },
            }),
        }));
        await controller._onFileDrop(/** @type {DragEvent} */ (/** @type {unknown} */ ({preventDefault: vi.fn(), dataTransfer: {items}})));
        expect(controller._modifying).toBe(false);
        expect(importFiles).not.toHaveBeenCalled();
        expect(showErrors).toHaveBeenCalledWith([expect.objectContaining({message: expect.stringMatching(/Book\.1\.mdx.*File unavailable/u)})]);
    });

    test.each(['items', 'files'])('a browser without the directory API can supply a complete dictionary through %s', async (mode) => {
        const controller = createDropController();
        const mdx = new File(['definition'], 'Book.mdx');
        const mdd = new File(['media'], 'Book.mdd');
        const files = [mdx, mdd];
        const items = mode === 'items' ? files.map((file) => ({kind: 'file', getAsFile: () => file})) : [];
        const importFiles = vi.fn(async () => {});
        const showErrors = vi.fn();
        Object.assign(controller, {
            _importFileDrop: {classList: {remove: vi.fn()}},
            _importModal: {setVisible: vi.fn()},
            _showErrors: showErrors,
            importFiles,
        });
        const dataTransfer = mode === 'items' ? {items, files} : {files};
        const task = controller._onFileDrop(/** @type {DragEvent} */ (/** @type {unknown} */ ({preventDefault: vi.fn(), dataTransfer})));
        // DataTransfer is no longer available once the drop event returns.
        items.length = 0;
        files.length = 0;
        await task;
        expect(showErrors).not.toHaveBeenCalled();
        expect(importFiles).toHaveBeenCalledExactlyOnceWith([mdx, mdd], null, null, null, new Map());
    });

    test('an empty file-picker change leaves the import dialog available', async () => {
        const controller = createControllerForInternalTests();
        const setVisible = vi.fn();
        Reflect.set(controller, '_importModal', {setVisible});
        const importFiles = vi.spyOn(controller, 'importFiles');
        await controller._onImportFileChange(/** @type {Event} */ (/** @type {unknown} */ ({currentTarget: {files: [], value: ''}})));
        expect(setVisible).not.toHaveBeenCalled();
        expect(importFiles).not.toHaveBeenCalled();
    });

    test('rejects directory enumeration when the browser reports a read error', async () => {
        const controller = createControllerForInternalTests();
        const expectedError = new DOMException('Directory became unavailable', 'NotReadableError');
        const directoryReader = /** @type {FileSystemDirectoryReader} */ ({
            readEntries(_success, failure) {
                failure?.(expectedError);
            },
        });

        await expect(readAllDirectoryEntries.call(controller, directoryReader)).rejects.toBe(expectedError);
    });

    test('surfaces directory enumeration failures instead of leaving a rejected drop event', async () => {
        const controller = createDropController();
        const expectedError = new DOMException('Directory became unavailable', 'NotReadableError');
        const remove = vi.fn();
        const setVisible = vi.fn();
        const showErrors = vi.fn();
        Reflect.set(controller, '_importFileDrop', {classList: {remove}});
        Reflect.set(controller, '_importModal', {setVisible});
        Reflect.set(controller, '_getAllFileEntries', vi.fn().mockRejectedValue(expectedError));
        Reflect.set(controller, '_showErrors', showErrors);
        const event = /** @type {DragEvent} */ (/** @type {unknown} */ ({
            preventDefault: vi.fn(),
            dataTransfer: {items: []},
        }));

        await expect(onFileDrop.call(controller, event)).resolves.toBeUndefined();
        expect(showErrors).toHaveBeenCalledWith([expectedError]);
        expect(setVisible).toHaveBeenCalledWith(false);
        expect(remove).toHaveBeenCalledWith('drag-over');
    });

    test('publishes a monotonic import completion boundary only when enabled', () => {
        const controller = createControllerForInternalTests();
        const dispatchEvent = vi.fn();
        class TestCustomEvent {
            /**
             * @param {string} type
             * @param {{detail?: unknown}} [options]
             */
            constructor(type, options) {
                this.type = type;
                this.detail = options?.detail;
            }
        }
        vi.stubGlobal('dispatchEvent', dispatchEvent);
        vi.stubGlobal('CustomEvent', TestCustomEvent);
        const details = {
            importRunGeneration: 7,
            importRunCurrent: true,
            errorCount: 0,
            importedTitles: ['JMdict'],
        };

        signalImportSessionCompletion.call(controller, details);
        expect(Reflect.has(globalThis, '__manabitanLastImportCompletion')).toBe(false);
        expect(dispatchEvent).not.toHaveBeenCalled();

        Reflect.set(globalThis, '__manabitanImportCompletionSignalEnabled', true);
        Reflect.set(globalThis, '__manabitanImportCompletionSequence', 4);
        signalImportSessionCompletion.call(controller, details);

        expect(Reflect.get(globalThis, '__manabitanImportCompletionSequence')).toBe(5);
        const completion = Reflect.get(globalThis, '__manabitanLastImportCompletion');
        expect(completion).toMatchObject({...details, sequence: 5});
        const completionRecord = /** @type {{completedAtMonotonicMs?: unknown}} */ (/** @type {unknown} */ (completion));
        const {completedAtMonotonicMs} = completionRecord;
        expect(completedAtMonotonicMs).toEqual(expect.any(Number));
        expect(Number.isFinite(completedAtMonotonicMs)).toBe(true);
        expect(completedAtMonotonicMs).toBeGreaterThanOrEqual(0);
        expect(dispatchEvent).toHaveBeenCalledOnce();
        expect(dispatchEvent.mock.calls[0][0]).toMatchObject({
            type: 'manabitan:dictionary-import-complete',
            detail: {...details, sequence: 5},
        });
    });

    test('watchdog recovery terminates an active MDX conversion worker', async () => {
        const controller = createControllerForInternalTests();
        const disconnect = vi.fn();
        const setDictionaryImportMode = vi.fn().mockResolvedValue(void 0);
        vi.stubGlobal('document', {querySelectorAll: vi.fn().mockReturnValue([])});
        Reflect.set(controller, '_activeImportRunGeneration', 4);
        Reflect.set(controller, '_activeImportOwnerId', 'mdx-owner');
        Reflect.set(controller, '_activeMdx', {disconnect});
        Reflect.set(controller, '_setRecommendedError', vi.fn());
        Reflect.set(controller, '_errorToString', vi.fn().mockReturnValue('timed out'));
        Reflect.set(controller, '_showErrors', vi.fn());
        Reflect.set(controller, '_recommendedDictionaryQueue', ['pending']);
        Reflect.set(controller, '_recommendedDictionaryActiveImport', true);
        Reflect.set(controller, '_recommendedDictionaryCurrentUrl', 'https://example.test/dictionary.mdx');
        Reflect.set(controller, '_updateRecommendedImportDebugState', vi.fn());
        Reflect.set(controller, '_setModifying', vi.fn());
        Reflect.set(controller, '_statusFooter', null);
        Reflect.set(controller, '_settingsController', {application: {api: {setDictionaryImportMode}}});
        Reflect.set(controller, '_triggerStorageChanged', vi.fn());

        Reflect.get(DictionaryImportController.prototype, '_forceRecoverHungImportSession').call(
            controller,
            new Error('MDX import did not complete within 180000ms'),
            'MDX import',
        );
        await Promise.resolve();

        expect(disconnect).toHaveBeenCalledOnce();
        expect(Reflect.get(controller, '_activeMdx')).toBeNull();
        expect(setDictionaryImportMode).toHaveBeenCalledWith(false, 'mdx-owner');
        expect(Reflect.get(controller, '_activeImportOwnerId')).toBeUndefined();
        expect(Reflect.get(controller, '_activeImportRunGeneration')).toBe(5);
    });

    test('page watchdog allows long imports that continue reporting progress', async () => {
        vi.useFakeTimers();
        const controller = createControllerForInternalTests();
        const forceRecover = vi.fn();
        Reflect.set(controller, '_forceRecoverHungImportSession', forceRecover);
        let resolveImport = /** @type {() => void} */ (() => {});
        const importPromise = new Promise((resolve) => {
            resolveImport = () => { resolve(void 0); };
        });
        const progressTracker = {lastActivityTime: performance.now(), lastForwardProgressTime: performance.now()};
        const result = runImportWithWatchdog.call(controller, importPromise, 'Test import', progressTracker);

        await vi.advanceTimersByTimeAsync(179_000);
        progressTracker.lastActivityTime = performance.now();
        progressTracker.lastForwardProgressTime = performance.now();
        await vi.advanceTimersByTimeAsync(179_000);
        resolveImport();

        await expect(result).resolves.toBeUndefined();
        expect(forceRecover).not.toHaveBeenCalled();
    });

    test('page watchdog recovers an import after sustained inactivity', async () => {
        vi.useFakeTimers();
        const controller = createControllerForInternalTests();
        const forceRecover = vi.fn();
        Reflect.set(controller, '_forceRecoverHungImportSession', forceRecover);
        const importPromise = new Promise(() => {});
        const progressTracker = {lastActivityTime: performance.now(), lastForwardProgressTime: performance.now()};
        const result = runImportWithWatchdog.call(controller, importPromise, 'Test import', progressTracker);
        const expectation = expect(result).rejects.toThrow(/without progress/);

        await vi.advanceTimersByTimeAsync(180_000);

        await expectation;
        expect(forceRecover).toHaveBeenCalledOnce();
    });

    test('page watchdog ignores duplicate callback activity without forward progress', async () => {
        vi.useFakeTimers();
        const controller = createControllerForInternalTests();
        const forceRecover = vi.fn();
        Reflect.set(controller, '_forceRecoverHungImportSession', forceRecover);
        const importPromise = new Promise(() => {});
        const progressTracker = {lastActivityTime: performance.now(), lastForwardProgressTime: performance.now()};
        const result = runImportWithWatchdog.call(controller, importPromise, 'Test import', progressTracker);
        const expectation = expect(result).rejects.toThrow(/without progress/);

        for (let elapsed = 0; elapsed < 180_000; elapsed += 30_000) {
            await vi.advanceTimersByTimeAsync(30_000);
            progressTracker.lastActivityTime = performance.now();
        }

        await expectation;
        expect(forceRecover).toHaveBeenCalledOnce();
    });

    test('publishes shared-session settings only after all worker results and enables every dictionary', async () => {
        const controller = createControllerForInternalTests();
        const triggerDatabaseUpdated = vi.fn().mockResolvedValue(void 0);
        const optionsFull = /** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [
                {
                    id: 'profile-1',
                    options: {
                        dictionaries: [],
                        general: {mainDictionary: '', sortFrequencyDictionary: null},
                    },
                },
                {
                    id: 'profile-2',
                    options: {
                        dictionaries: [],
                        general: {mainDictionary: '', sortFrequencyDictionary: null},
                    },
                },
            ],
        }));
        const modifyGlobalSettings = vi.fn(async (targets) => {
            for (const target of targets) {
                if (target.action !== 'ensureDictionary') { continue; }
                const profile = optionsFull.profiles.find(({id}) => id === target.profileId);
                if (profile && !profile.options.dictionaries.some(({name}) => name === target.item.name)) {
                    profile.options.dictionaries.push(target.item);
                }
            }
            return targets.map(() => ({}));
        });
        Reflect.set(controller, '_activeImportRunGeneration', 11);
        const getOptionsFull = vi.fn(async () => optionsFull);
        Reflect.set(controller, '_settingsController', {
            profileIndex: 1,
            getOptionsContext: () => ({profileId: 'profile-2', index: 1}),
            application: {api: {triggerDatabaseUpdated}},
            getOptionsFull,
            modifyGlobalSettings,
        });
        Reflect.set(controller, '_recordImportDebugSnapshot', vi.fn());
        Reflect.set(controller, '_showErrors', vi.fn());

        /** @type {Record<string, unknown>[]} */
        const deferredFinalizations = [];
        /**
         * @param {string} title
         * @param {boolean} finalizeImportSession
         * @returns {Record<string, unknown>}
         */
        const createContext = (title, finalizeImportSession) => ({
            dictionaryTitle: `${title}.zip`,
            importStartTime: performance.now(),
            importDetails: {},
            importResult: {
                result: {title, revision: '1', sequenced: false, styles: ''},
                errors: [],
                debug: {usesFallbackStorage: false, useImportSession: true, finalizeImportSession},
            },
            workerImportStartTime: performance.now(),
            workerImportEndTime: performance.now(),
            useImportSession: true,
            finalizeImportSession,
            importRunGeneration: 11,
            profilesDictionarySettings: null,
            localPhaseTimings: [],
            deferredFinalizations,
        });

        await finalizeImportedDictionaryResult.call(controller, createContext('JMdict', false));
        await finalizeImportedDictionaryResult.call(controller, createContext('JMnedict', true));

        expect(deferredFinalizations).toHaveLength(2);
        expect(modifyGlobalSettings).not.toHaveBeenCalled();
        expect(triggerDatabaseUpdated).not.toHaveBeenCalled();

        const result = await finalizeDeferredImportedDictionaries.call(controller, deferredFinalizations, 11);

        expect(result.errors).toHaveLength(0);
        expect(result.importedTitles).toStrictEqual(['JMdict', 'JMnedict']);
        expect(triggerDatabaseUpdated).toHaveBeenCalledTimes(1);
        expect(deferredFinalizations).toHaveLength(0);
        expect(getOptionsFull).toHaveBeenCalledTimes(3);
        expect(optionsFull.profiles[0].options.dictionaries).toMatchObject([
            {name: 'JMdict', enabled: false},
            {name: 'JMnedict', enabled: false},
        ]);
        expect(optionsFull.profiles[1].options.dictionaries).toMatchObject([
            {name: 'JMdict', enabled: true},
            {name: 'JMnedict', enabled: true},
        ]);
    });

    test('prefetches optionsFull for first deferred dictionary and skips it for subsequent ones', async () => {
        const controller = createControllerForInternalTests();
        const optionsFull = {
            profiles: [
                {
                    id: 'profile-1',
                    options: {
                        dictionaries: /** @type {Array<{name: string, enabled: boolean}>} */ ([]),
                        general: {mainDictionary: '', sortFrequencyDictionary: '', popupBlurByFrequencyDictionary: ''},
                    },
                },
            ],
        };
        const getOptionsFull = vi.fn().mockResolvedValue(optionsFull);
        const modifyGlobalSettings = vi.fn().mockResolvedValue([{result: null}]);
        const triggerDatabaseUpdated = vi.fn().mockResolvedValue(void 0);
        Reflect.set(controller, '_activeImportRunGeneration', 23);
        Reflect.set(controller, '_settingsController', {
            optionsRevision: 3,
            localModifyRevision: 1,
            profileIndexChangeGeneration: 2,
            profileIndex: 0,
            getOptionsContext: () => ({profileId: 'profile-1', index: 0}),
            application: {api: {triggerDatabaseUpdated}},
            getOptionsFull,
            modifyGlobalSettings,
        });
        Reflect.set(controller, '_recordImportDebugSnapshot', vi.fn());
        Reflect.set(controller, '_showErrors', vi.fn());
        const startPrefetch = Reflect.get(controller, '_startPrefetchOptionsFull');
        const finalizeItem = Reflect.get(controller, '_finalizeImportedDictionaryResult');
        const finalizeDeferred = Reflect.get(controller, '_finalizeDeferredImportedDictionaries');

        /** @type {import('../ext/js/pages/settings/dictionary-import-controller.js').DeferredDictionaryFinalization[]} */
        const deferredFinalizations = [];
        const firstPrefetch = startPrefetch.call(controller, deferredFinalizations, {});
        expect(firstPrefetch).not.toBeNull();
        if (firstPrefetch === null) { throw new Error('Expected prefetch state'); }
        await firstPrefetch.promise;
        expect(getOptionsFull).toHaveBeenCalledTimes(1);

        await finalizeItem.call(controller, {
            dictionaryTitle: 'JMdict.zip',
            importStartTime: performance.now(),
            importDetails: {},
            importResult: {
                result: {title: 'JMdict', revision: '1', sequenced: false, styles: '', version: 3, importDate: 0, prefixWildcardsSupported: false},
                errors: [],
                debug: {usesFallbackStorage: false, useImportSession: true, finalizeImportSession: true, phaseTimings: []},
            },
            workerImportStartTime: performance.now(),
            workerImportEndTime: performance.now(),
            useImportSession: true,
            finalizeImportSession: true,
            importRunGeneration: 23,
            profilesDictionarySettings: null,
            localPhaseTimings: [],
            deferredFinalizations,
            prefetchedOptionsState: firstPrefetch,
        });
        expect(startPrefetch.call(controller, deferredFinalizations, {})).toBeNull();

        optionsFull.profiles[0].options.dictionaries.push({name: 'JMdict', enabled: true});
        const result = await finalizeDeferred.call(controller, deferredFinalizations, 23);
        expect(result.errors).toHaveLength(0);
        // Once for initial prefetch, once for post-trigger visibility read (not a second read inside _addDictionarySettings).
        expect(getOptionsFull).toHaveBeenCalledTimes(2);
    });

    test('continues deferred finalization after an item failure and still refreshes once', async () => {
        const controller = createControllerForInternalTests();
        const triggerDatabaseUpdated = vi.fn().mockResolvedValue(void 0);
        const finalizeItem = vi.fn()
            .mockRejectedValueOnce(new Error('first settings write failed'))
            .mockResolvedValueOnce({errors: [], importedTitle: 'JMnedict'});
        const verifyVisible = vi.fn().mockResolvedValue(void 0);
        Reflect.set(controller, '_activeImportRunGeneration', 17);
        const optionsFull = {profiles: [{id: 'profile-2', options: {dictionaries: [{name: 'JMnedict', enabled: true}]}}]};
        let currentProfileId = 'profile-2';
        const getOptionsFull = vi.fn(async () => {
            currentProfileId = 'profile-1';
            return optionsFull;
        });
        Reflect.set(controller, '_settingsController', {
            getOptionsContext: () => ({profileId: currentProfileId, index: currentProfileId === 'profile-2' ? 1 : 0}),
            getOptionsFull,
            application: {api: {triggerDatabaseUpdated}},
        });
        Reflect.set(controller, '_finalizeImportedDictionaryResult', finalizeItem);
        Reflect.set(controller, '_verifyImportedDictionaryVisible', verifyVisible);
        Reflect.set(controller, '_recordImportLocalPhase', vi.fn());
        const contexts = [
            {dictionaryTitle: 'JMdict.zip', profilesDictionarySettings: null, localPhaseTimings: []},
            {dictionaryTitle: 'JMnedict.zip', profilesDictionarySettings: null, localPhaseTimings: []},
        ];

        const result = await finalizeDeferredImportedDictionaries.call(controller, contexts, 17);

        expect(result.errors).toHaveLength(1);
        expect(result.errors[0].message).toContain('JMdict.zip');
        expect(result.importedTitles).toStrictEqual(['JMnedict']);
        expect(finalizeItem).toHaveBeenCalledTimes(2);
        expect(triggerDatabaseUpdated).toHaveBeenCalledTimes(1);
        expect(verifyVisible).toHaveBeenCalledWith('JMnedict', true, optionsFull, 'profile-2');
        expect(contexts).toHaveLength(0);
    });

    test('falls back to per-dictionary reads when the shared post-write snapshot fails', async () => {
        const controller = createControllerForInternalTests();
        const triggerDatabaseUpdated = vi.fn().mockResolvedValue(void 0);
        const snapshotError = new Error('Fresh options snapshot unavailable');
        const optionsFull = {profiles: [{id: 'profile-1', options: {dictionaries: [{name: 'JMdict', enabled: true}, {name: 'JMnedict', enabled: true}]}}]};
        const getOptionsFull = vi.fn().mockRejectedValueOnce(snapshotError).mockResolvedValue(optionsFull);
        const finalizeItem = vi.fn(async (context) => ({errors: [], importedTitle: context.dictionaryTitle.replace('.zip', '')}));
        Reflect.set(controller, '_activeImportRunGeneration', 21);
        Reflect.set(controller, '_settingsController', {
            getOptionsContext: () => ({profileId: 'profile-1', index: 0}),
            application: {api: {triggerDatabaseUpdated}},
            getOptionsFull,
        });
        Reflect.set(controller, '_finalizeImportedDictionaryResult', finalizeItem);
        Reflect.set(controller, '_recordImportLocalPhase', vi.fn());
        const contexts = [
            {dictionaryTitle: 'JMdict.zip', profilesDictionarySettings: null, localPhaseTimings: []},
            {dictionaryTitle: 'JMnedict.zip', profilesDictionarySettings: null, localPhaseTimings: []},
        ];

        const result = await finalizeDeferredImportedDictionaries.call(controller, contexts, 21);

        expect(getOptionsFull).toHaveBeenCalledTimes(3);
        expect(triggerDatabaseUpdated).toHaveBeenCalledOnce();
        expect(result.importedTitles).toStrictEqual(['JMdict', 'JMnedict']);
        expect(result.errors).toStrictEqual([]);
    });

    test('keeps every item failed when the shared and per-dictionary option reads fail', async () => {
        const controller = createControllerForInternalTests();
        const triggerDatabaseUpdated = vi.fn().mockResolvedValue(void 0);
        const snapshotError = new Error('Fresh options snapshot unavailable');
        const getOptionsFull = vi.fn().mockRejectedValue(snapshotError);
        const finalizeItem = vi.fn(async (context) => ({errors: [], importedTitle: context.dictionaryTitle}));
        Reflect.set(controller, '_activeImportRunGeneration', 22);
        Reflect.set(controller, '_settingsController', {
            getOptionsContext: () => ({profileId: 'profile-1', index: 0}),
            application: {api: {triggerDatabaseUpdated}},
            getOptionsFull,
        });
        Reflect.set(controller, '_finalizeImportedDictionaryResult', finalizeItem);
        Reflect.set(controller, '_recordImportLocalPhase', vi.fn());
        const contexts = [
            {dictionaryTitle: 'JMdict.zip', profilesDictionarySettings: null, localPhaseTimings: []},
            {dictionaryTitle: 'JMnedict.zip', profilesDictionarySettings: null, localPhaseTimings: []},
        ];

        const result = await finalizeDeferredImportedDictionaries.call(controller, contexts, 22);

        expect(getOptionsFull).toHaveBeenCalledTimes(3);
        expect(result.importedTitles).toStrictEqual([]);
        expect(result.errors).toHaveLength(2);
        expect(result.errors.every((error) => error.message === snapshotError.message)).toBe(true);
    });

    test('drops stale deferred finalizations without publishing settings or notifications', async () => {
        const controller = createControllerForInternalTests();
        const triggerDatabaseUpdated = vi.fn().mockResolvedValue(void 0);
        const finalizeItem = vi.fn();
        Reflect.set(controller, '_activeImportRunGeneration', 19);
        Reflect.set(controller, '_settingsController', {application: {api: {triggerDatabaseUpdated}}});
        Reflect.set(controller, '_finalizeImportedDictionaryResult', finalizeItem);
        const contexts = [{dictionaryTitle: 'JMdict.zip'}];

        const result = await finalizeDeferredImportedDictionaries.call(controller, contexts, 18);

        expect(result.errors).toHaveLength(1);
        expect(result.importedTitles).toHaveLength(0);
        expect(finalizeItem).not.toHaveBeenCalled();
        expect(triggerDatabaseUpdated).not.toHaveBeenCalled();
        expect(contexts).toHaveLength(0);
    });

    test('treats missing active-profile enablement as a failed import verification', async () => {
        const controller = createControllerForInternalTests();
        Reflect.set(controller, '_settingsController', {
            profileIndex: 0,
            getOptionsContext: () => ({profileId: 'profile-1', index: 0}),
            getOptionsFull: vi.fn().mockResolvedValue({
                profiles: [{id: 'profile-1', options: {dictionaries: [{name: 'JMdict', enabled: false}]}}],
            }),
        });

        await expect(verifyImportedDictionaryVisible.call(controller, 'JMdict', true)).rejects.toThrow(/not enabled/);
    });


    test('visibility checks the exact installed title, not its trimmed sibling', async () => {
        const title = ' \ufeffJMdict ';
        const controller = createControllerForInternalTests();
        const exact = {name: title, enabled: true};
        const sibling = {name: 'JMdict', enabled: false};
        Reflect.set(controller, '_settingsController', {
            profileIndex: 0,
            getOptionsContext: () => ({profileId: 'profile-1', index: 0}),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: [{id: 'profile-1', options: {dictionaries: [exact, sibling]}}]}),
        });
        await expect(verifyImportedDictionaryVisible.call(controller, title, true)).resolves.toBeUndefined();
        exact.enabled = false;
        sibling.enabled = true;
        await expect(verifyImportedDictionaryVisible.call(controller, title, true)).rejects.toThrow('was not enabled');
    });

    test.each(['owned', 'other-token', 'missing-generation', 'published', 'cleanup-failed'])('failed replacement cleans only its own staged generation (%s)', async (scenario) => {
        const controller = createControllerForInternalTests();
        const failure = new Error('Selected dictionary changed');
        const replaceDictionaryTitle = vi.fn().mockRejectedValue(failure);
        const deleteDictionaryByTitle = vi.fn();
        if (scenario === 'cleanup-failed') { deleteDictionaryByTitle.mockRejectedValue(new Error('Already gone')); }
        const title = 'Book [update-staging attempt]';
        const result = {
            title,
            sourceTitle: 'Book',
            storageGenerationId: scenario === 'missing-generation' ? '' : 'pending',
            updateSessionToken: scenario === 'other-token' ? 'other' : 'attempt',
            transientUpdateStage: scenario === 'published' ? void 0 : 'update-staging',
            importSuccess: true,
        };
        Object.assign(controller, {
            _settingsController: {application: {api: {replaceDictionaryTitle, deleteDictionaryByTitle}}},
            _recordImportDebugSnapshot: vi.fn(),
            _tryImportDictionaryOffscreen: vi.fn().mockResolvedValue({result, errors: []}),
        });
        const operation = importDictionaryFromZip.call(controller, new File([], 'book.zip'), {}, {
            replacementDictionaryTitle: 'Book',
            expectedGenerationId: 'original',
            dictionaryTitleOverride: title,
            updateSessionToken: 'attempt',
        }, false, false, vi.fn());
        if (scenario === 'owned' || scenario === 'cleanup-failed') {
            await expect(operation).rejects.toBe(failure);
            expect(replaceDictionaryTitle).toHaveBeenCalledWith(expect.objectContaining({expectedGenerationId: 'original'}));
            expect(deleteDictionaryByTitle).toHaveBeenCalledExactlyOnceWith(title, 'pending');
        } else {
            await expect(operation).rejects.toThrow(/invalid dictionary replacement/i);
            expect(replaceDictionaryTitle).not.toHaveBeenCalled();
            expect(deleteDictionaryByTitle).not.toHaveBeenCalled();
        }
    });

    test.each(['', ' \ufeff'])('profile update preserves exact titles: %j', async (padding) => {
        const oldTitle = `${padding}Jitendex.org [2025-01-01]${padding}`;
        const newTitle = `${padding}Jitendex.org [2026-02-05]${padding}`;
        const controller = createControllerForInternalTests();
        const replaceDictionaryTitle = vi.fn().mockResolvedValue(void 0);
        const triggerDatabaseUpdated = vi.fn().mockResolvedValue(void 0);
        const verifyImportedDictionaryVisible = vi.fn().mockResolvedValue(void 0);
        const addDictionarySettings = vi.fn().mockResolvedValue([]);
        const removeDictionarySettingsByName = vi.fn().mockResolvedValue(void 0);
        const showErrors = vi.fn();
        Reflect.set(controller, '_settingsController', {
            refresh: vi.fn().mockResolvedValue(void 0),
            application: {
                api: {
                    replaceDictionaryTitle,
                    triggerDatabaseUpdated,
                },
            },
        });
        Reflect.set(controller, '_verifyImportedDictionaryVisible', verifyImportedDictionaryVisible);
        Reflect.set(controller, '_addDictionarySettings', addDictionarySettings);
        Reflect.set(controller, '_removeDictionarySettingsByName', removeDictionarySettingsByName);
        Reflect.set(controller, '_showErrors', showErrors);
        Reflect.set(controller, '_recordImportDebugSnapshot', vi.fn());
        Reflect.set(controller, '_tryImportDictionaryOffscreen', vi.fn().mockResolvedValue({
            result: {title: 'Jitendex staged [update-staging token123]', sourceTitle: newTitle, transientUpdateStage: 'update-staging', importSuccess: true, storageGenerationId: 'generation'},
            errors: [],
            debug: {importerDebug: {phaseTimings: []}},
        }));

        const result = await importDictionaryFromZip.call(
            controller,
            new File([new Uint8Array([1, 2, 3])], 'Jitendex staged [update-staging token123].zip', {type: 'application/zip'}),
            {
                'profile-1': [{
                    index: 0,
                    alias: 'Jitendex',
                    name: oldTitle,
                    enabled: true,
                    allowSecondarySearches: false,
                    definitionsCollapsible: 'not-collapsible',
                    partsOfSpeechFilter: false,
                    useDeinflections: true,
                }],
            },
            /** @type {import('dictionary-importer').ImportDetails} */ (/** @type {unknown} */ ({
                replacementDictionaryTitle: oldTitle,
                updateSessionToken: 'token123',
                yomitanVersion: '1.2.3.4',
            })),
            false,
            false,
            vi.fn(),
        );

        expect(result.errors).toHaveLength(0);
        expect(result.importedTitle).toBe(newTitle);
        expect(replaceDictionaryTitle).toHaveBeenCalledTimes(1);
        const receipt = {title: newTitle, sourceTitle: newTitle, replacedDictionaryTitle: oldTitle, updateSessionToken: 'token123', importSuccess: true, storageGenerationId: 'generation'};
        expect(replaceDictionaryTitle).toHaveBeenCalledWith(expect.objectContaining({
            toDictionaryTitle: newTitle, replacedDictionaryTitle: oldTitle, summary: receipt,
        }));
        expect(triggerDatabaseUpdated).toHaveBeenCalledTimes(1);
        expect(verifyImportedDictionaryVisible).toHaveBeenCalledWith(newTitle, false);
        expect(addDictionarySettings).toHaveBeenCalledTimes(1);
        expect(addDictionarySettings).toHaveBeenCalledWith(receipt, expect.objectContaining({
            'profile-1': [expect.objectContaining({name: oldTitle})],
        }));
        expect(removeDictionarySettingsByName).not.toHaveBeenCalled();
        expect(showErrors).not.toHaveBeenCalled();
    });
});

describe('DictionaryImportController URL download cancellation', () => {
    const downloadDictionaryFileViaXhr = /** @type {(this: DictionaryImportController, url: string, timeoutMs: number, onProgress: import('dictionary-worker').ImportProgressCallback, abortSignal: AbortSignal) => Promise<File>} */ (getDictionaryImportControllerMethod('_downloadDictionaryFileViaXhr'));

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    test('does not send XHR when the abort signal is already cancelled', async () => {
        /** @type {FakeXMLHttpRequest[]} */
        const requests = [];
        class FakeXMLHttpRequest {
            /** */
            constructor() {
                this.open = vi.fn();
                this.send = vi.fn();
                this.abort = vi.fn();
                this.getResponseHeader = vi.fn(() => null);
                this.responseType = '';
                this.timeout = 0;
                this.onload = null;
                this.onerror = null;
                this.onabort = null;
                this.ontimeout = null;
                this.onprogress = null;
                this.status = 0;
                this.response = null;
                requests.push(this);
            }
        }
        vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);

        const controller = createControllerForInternalTests();
        const abortController = new AbortController();
        abortController.abort(new Error('Cancelled before download'));

        await expect(downloadDictionaryFileViaXhr.call(
            controller,
            'https://example.com/dictionary.zip',
            1000,
            vi.fn(),
            abortController.signal,
        )).rejects.toThrow('Cancelled before download');

        expect(requests).toHaveLength(1);
        expect(requests[0].open).toHaveBeenCalledTimes(1);
        expect(requests[0].send).not.toHaveBeenCalled();
    });
});
