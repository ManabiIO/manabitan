/* Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later */
import {describe, expect, test, vi} from 'vitest';
import {createDictionaryImportBusyError} from '../ext/js/core/dictionary-import-busy-error.js';
import {ExtensionError} from '../ext/js/core/extension-error.js';
import {log} from '../ext/js/core/log.js';
import {deferPromise} from '../ext/js/core/utilities.js';
import {DictionaryController} from '../ext/js/pages/settings/dictionary-controller.js';
/**
 * @param {string} name
 * @returns {Function}
 */
function getDictionaryControllerMethod(name) {
    const method = /** @type {unknown} */ (Reflect.get(DictionaryController.prototype, name));
    if (typeof method !== 'function') { throw new Error(`Expected DictionaryController.${name} to be a function`); }
    return method;
}

describe('DictionaryController installed-dictionary setting reconciliation', () => {
    test('preserves intentional duplicate aliases and removes only truly missing dictionaries', async () => {
        const modifyGlobalSettings = vi.fn().mockResolvedValue([]);
        const optionsFull = {
            profiles: [{id: 'profile-a',
                options: {
                    dictionaries: [
                        {name: 'JMdict', alias: 'Primary', enabled: true},
                        {name: 'Unknown', alias: 'Orphan', enabled: true},
                        {name: 'JMdict', alias: 'Secondary', enabled: false},
                    ],
                }}],
        };
        const dictionaries = [
            {title: 'JMdict', styles: 'old'},
            {title: 'Jitendex', styles: 'new'},
        ];
        await DictionaryController.ensureDictionarySettings(
            /** @type {any} */ ({modifyGlobalSettings}),
            /** @type {any} */ (dictionaries),
            /** @type {any} */ (optionsFull),
            true,
            false,
        );

        expect(optionsFull.profiles[0].options.dictionaries).toStrictEqual([
            {name: 'JMdict', alias: 'Primary', enabled: true},
            {name: 'JMdict', alias: 'Secondary', enabled: false},
            DictionaryController.createDefaultDictionarySettings('Jitendex', false, 'new'),
        ]);
        expect(modifyGlobalSettings).toHaveBeenCalledOnce();
        expect(modifyGlobalSettings).toHaveBeenCalledWith([
            {
                action: 'removeDictionaryByName',
                profileId: 'profile-a',
                name: 'Unknown',
            },
            {
                action: 'ensureDictionary',
                profileId: 'profile-a',
                item: DictionaryController.createDefaultDictionarySettings('Jitendex', false, 'new'),
            },
        ]);
    });

    test('does not overwrite a newer enablement change from a stale options snapshot', async () => {
        /** @type {unknown[]} */
        const backendDictionaries = [
            {name: 'JMdict', alias: 'My alias', enabled: true},
            {name: 'Unknown', alias: 'Stale', enabled: true},
        ];
        const modifyGlobalSettings = vi.fn(async (/** @type {import('settings-modifications').Modification[]} */ modifications) => {
            for (const modification of modifications) {
                switch (modification.action) {
                    case 'removeDictionary':
                    case 'removeDictionaryByName': {
                        for (let i = backendDictionaries.length - 1; i >= 0; --i) {
                            if (Reflect.get(/** @type {object} */ (backendDictionaries[i]), 'name') === modification.name) { backendDictionaries.splice(i, 1); }
                        }

                        break;
                    }
                    case 'push': {
                        backendDictionaries.push(...modification.items);

                        break;
                    }
                    case 'ensureDictionary': {
                        if (!backendDictionaries.some((entry) => Reflect.get(/** @type {object} */ (entry), 'name') === modification.item.name)) {
                            backendDictionaries.push(modification.item);
                        }

                        break;
                    }
                    default: {
                        throw new Error('Unexpected whole-array replacement');
                    }
                }
            }
            return [];
        });
        const staleOptions = {
            profiles: [{id: 'profile-a',
                options: {
                    dictionaries: [
                        {name: 'JMdict', alias: 'My alias', enabled: false},
                        {name: 'Unknown', alias: 'Stale', enabled: true},
                    ],
                }}],
        };

        await DictionaryController.ensureDictionarySettings(
            /** @type {any} */ ({modifyGlobalSettings}),
            /** @type {any} */ ([{title: 'JMdict', styles: ''}]),
            /** @type {any} */ (staleOptions),
            true,
            false,
        );

        expect(backendDictionaries).toStrictEqual([{name: 'JMdict', alias: 'My alias', enabled: true}]);
        expect(modifyGlobalSettings).toHaveBeenCalledWith([{
            action: 'removeDictionaryByName',
            profileId: 'profile-a',
            name: 'Unknown',
        }]);
    });

    test('does not write when all installed dictionary aliases are present', async () => {
        const modifyGlobalSettings = vi.fn().mockResolvedValue([]);
        const optionsFull = {
            profiles: [{
                options: {
                    dictionaries: [
                        {name: 'JMdict', alias: 'Primary', enabled: true},
                        {name: 'JMdict', alias: 'Secondary', enabled: false},
                    ],
                },
            }],
        };
        await DictionaryController.ensureDictionarySettings(
            /** @type {any} */ ({modifyGlobalSettings}),
            /** @type {any} */ ([{title: 'JMdict', styles: ''}]),
            /** @type {any} */ (optionsFull),
            true,
            false,
        );

        expect(modifyGlobalSettings).not.toHaveBeenCalled();
        expect(optionsFull.profiles[0].options.dictionaries).toHaveLength(2);
    });
});

describe('DictionaryController database refresh ordering', () => {
    /** @returns {DictionaryController} */
    function createRefreshController() {
        const controller = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
        Reflect.set(controller, '_databaseStateToken', null);
        Reflect.set(controller, '_entriesUpdateToken', null);
        Reflect.set(controller, '_dictionaries', [{title: 'Dictionary'}]);
        Reflect.set(controller, '_dictionaryEntries', []);
        Reflect.set(controller, '_dictionaryInstallCountNode', null);
        Reflect.set(controller, '_noDictionariesInstalledWarnings', []);
        Reflect.set(controller, '_updateMainDictionarySelectOptions', vi.fn());
        Reflect.set(controller, '_updateDictionaryEntryCount', vi.fn());
        Reflect.set(controller, '_updateDictionariesEnabledWarnings', vi.fn());
        Reflect.set(controller, '_createDictionaryEntry', vi.fn());
        Reflect.set(controller, '_settingsController', {
            getOptionsContext: () => ({index: 0, profileId: 'profile-a'}),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: []}),
            modifyGlobalSettings: vi.fn().mockResolvedValue([]),
        });
        return controller;
    }

    test.each(['original', 'replacement'])('refresh only keeps pending download URLs for the original installation (%s)', async (storageGenerationId) => {
        const controller = createRefreshController();
        const createEntry = vi.fn();
        const url = 'https://example.org/original.zip';
        Object.assign(controller, {
            _dictionaryEntries: [{dictionaryTitle: 'Book', generationId: 'original', updateDownloadUrl: url, cleanup: vi.fn()}],
            _dictionaries: [{title: 'Book', storageGenerationId}],
            _createDictionaryEntry: createEntry,
        });
        Reflect.set(controller._settingsController, 'getOptions', async () => ({dictionaries: [{name: 'Book'}]}));
        await controller._updateEntries(null, false);
        expect(createEntry.mock.calls[0][4]).toBe(storageGenerationId === 'original' ? url : null);
    });

    test('an options-only render cannot strand a completed delete refresh', async () => {
        const controller = createRefreshController();
        const complete = vi.fn();
        Object.assign(controller, {
            _onDictionariesUpdate: complete,
            _settingsController: {getDictionaryInfo: async () => []},
            _updateEntries: async () => { Reflect.set(controller, '_entriesUpdateToken', {}); },
        });
        await controller._onDatabaseUpdated({type: 'dictionary', cause: 'delete'});
        expect(complete).toHaveBeenCalledOnce();
    });

    test('a stale delete confirmation cannot overwrite a newer target', async () => {
        const controller = createRefreshController();
        const pending = Promise.withResolvers();
        const names = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce([]);
        const label = {textContent: ''};
        const node = {dataset: {}, querySelector: () => label};
        const modal = {node, setVisible: vi.fn()};
        Object.assign(controller, {_deleteDictionaryModal: modal, getProfileNamesUsingDictionary: names});
        const first = controller.deleteDictionary('First');
        await controller.deleteDictionary('Second');
        pending.resolve([]);
        await first;
        expect(modal.setVisible).toHaveBeenCalledOnce();
        expect(node.dataset).toEqual({dictionaryTitle: 'Second'});
    });

    test('delete confirmation includes profiles using only the popup blur selector', async () => {
        const controller = createRefreshController();
        const profiles = [{name: 'Reader', options: {general: {popupBlurByFrequencyDictionary: 'Book'}, dictionaries: []}}];
        Reflect.set(controller, '_settingsController', {getOptionsFull: async () => ({profiles})});
        await expect(controller.getProfileNamesUsingDictionary('Book')).resolves.toEqual(['Reader']);
    });

    test('an older options response cannot render entries after a newer database refresh', async () => {
        const olderOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const newerOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const getOptions = vi.fn()
            .mockReturnValueOnce(olderOptions.promise)
            .mockReturnValueOnce(newerOptions.promise);
        const settingsController = {
            getOptionsContext: () => ({index: 0, profileId: 'profile-a'}),
            getDictionaryInfo: vi.fn()
                .mockResolvedValueOnce([{title: 'Old dictionary'}])
                .mockResolvedValueOnce([{title: 'New dictionary'}]),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: []}),
            modifyGlobalSettings: vi.fn().mockResolvedValue([]),
            getOptions,
        };
        const controller = createRefreshController();
        const createEntry = vi.fn();
        Reflect.set(controller, '_settingsController', settingsController);
        Reflect.set(controller, '_createDictionaryEntry', createEntry);

        const olderRefresh = controller._onDatabaseUpdated();
        await vi.waitFor(() => { expect(getOptions).toHaveBeenCalledOnce(); });
        const newerRefresh = controller._onDatabaseUpdated();
        await vi.waitFor(() => { expect(getOptions).toHaveBeenCalledTimes(2); });

        newerOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'New dictionary'}]})));
        await newerRefresh;
        olderOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Old dictionary'}]})));
        await olderRefresh;

        expect(createEntry).toHaveBeenCalledOnce();
        expect(createEntry).toHaveBeenCalledWith(0, 'profile-a', {name: 'New dictionary'}, {title: 'New dictionary'}, null, null);
    });

    test('an older options event cannot render entries after a newer options event', async () => {
        const olderOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const newerOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const getOptions = vi.fn().mockReturnValueOnce(olderOptions.promise).mockReturnValueOnce(newerOptions.promise);
        const controller = createRefreshController();
        Reflect.set(controller, '_settingsController', {...Reflect.get(controller, '_settingsController'), getOptions});
        const createEntry = vi.fn();
        Reflect.set(controller, '_createDictionaryEntry', createEntry);

        const olderRefresh = controller._refreshEntriesAfterOptionsChanged();
        const newerRefresh = controller._refreshEntriesAfterOptionsChanged();
        newerOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Dictionary', alias: 'New'}]})));
        await newerRefresh;
        olderOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Dictionary', alias: 'Old'}]})));
        await olderRefresh;

        expect(createEntry).toHaveBeenCalledOnce();
        expect(createEntry).toHaveBeenCalledWith(0, 'profile-a', {name: 'Dictionary', alias: 'New'}, {title: 'Dictionary'}, null, null);
    });

    test('a pending options refresh cannot render after a database refresh supersedes it', async () => {
        const olderOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const newerOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const getOptions = vi.fn().mockReturnValueOnce(olderOptions.promise).mockReturnValueOnce(newerOptions.promise);
        const controller = createRefreshController();
        Reflect.set(controller, '_settingsController', {
            getOptionsContext: () => ({index: 0, profileId: 'profile-a'}),
            getDictionaryInfo: vi.fn().mockResolvedValue([{title: 'Fresh dictionary'}]),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: []}),
            modifyGlobalSettings: vi.fn().mockResolvedValue([]),
            getOptions,
        });
        const createEntry = vi.fn();
        Reflect.set(controller, '_createDictionaryEntry', createEntry);

        const olderRefresh = controller._refreshEntriesAfterOptionsChanged();
        await vi.waitFor(() => { expect(getOptions).toHaveBeenCalledOnce(); });
        const newerRefresh = controller._onDatabaseUpdated();
        await vi.waitFor(() => { expect(getOptions).toHaveBeenCalledTimes(2); });
        newerOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Fresh dictionary'}]})));
        await newerRefresh;
        olderOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Dictionary'}]})));
        await olderRefresh;

        expect(createEntry).toHaveBeenCalledOnce();
        expect(createEntry).toHaveBeenCalledWith(0, 'profile-a', {name: 'Fresh dictionary'}, {title: 'Fresh dictionary'}, null, null);
    });

    test('a pending database refresh cannot render after a newer options refresh', async () => {
        const olderOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const newerOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const getOptions = vi.fn().mockReturnValueOnce(olderOptions.promise).mockReturnValueOnce(newerOptions.promise);
        const controller = createRefreshController();
        Reflect.set(controller, '_settingsController', {
            getOptionsContext: () => ({index: 0, profileId: 'profile-a'}),
            getDictionaryInfo: vi.fn().mockResolvedValue([{title: 'Dictionary'}]),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: []}),
            modifyGlobalSettings: vi.fn().mockResolvedValue([]),
            getOptions,
        });
        const createEntry = vi.fn();
        Reflect.set(controller, '_createDictionaryEntry', createEntry);

        const olderRefresh = controller._onDatabaseUpdated();
        await vi.waitFor(() => { expect(getOptions).toHaveBeenCalledOnce(); });
        const newerRefresh = controller._refreshEntriesAfterOptionsChanged();
        await vi.waitFor(() => { expect(getOptions).toHaveBeenCalledTimes(2); });
        newerOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Dictionary', alias: 'New'}]})));
        await newerRefresh;
        olderOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Dictionary', alias: 'Old'}]})));
        await olderRefresh;

        expect(createEntry).toHaveBeenCalledOnce();
        expect(createEntry).toHaveBeenCalledWith(0, 'profile-a', {name: 'Dictionary', alias: 'New'}, {title: 'Dictionary'}, null, null);
    });

    test('metadata fetched after an options refresh renders the new dictionary with current options', async () => {
        const metadata = /** @type {import('core').DeferredPromiseDetails<import('dictionary-importer').Summary[]>} */ (deferPromise());
        const oldOptions = /** @type {import('core').DeferredPromiseDetails<import('settings').ProfileOptions>} */ (deferPromise());
        const currentOptions = /** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'New dictionary', alias: 'Latest'}]}));
        const getOptions = vi.fn().mockReturnValueOnce(oldOptions.promise).mockResolvedValue(currentOptions);
        const controller = createRefreshController();
        Reflect.set(controller, '_settingsController', {
            ...Reflect.get(controller, '_settingsController'),
            getDictionaryInfo: vi.fn().mockReturnValue(metadata.promise),
            getOptions,
        });
        const createEntry = vi.fn();
        Reflect.set(controller, '_createDictionaryEntry', createEntry);

        const refresh = controller._onDatabaseUpdated();
        const optionsRefresh = controller._refreshEntriesAfterOptionsChanged();
        await vi.waitFor(() => { expect(getOptions).toHaveBeenCalledOnce(); });
        metadata.resolve(/** @type {import('dictionary-importer').Summary[]} */ (/** @type {unknown} */ ([{title: 'New dictionary'}])));
        await refresh;
        oldOptions.resolve(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Dictionary', alias: 'Stale'}]})));
        await optionsRefresh;

        expect(createEntry).toHaveBeenCalledOnce();
        expect(createEntry).toHaveBeenCalledWith(0, 'profile-a', currentOptions.dictionaries[0], {title: 'New dictionary'}, null, null);
        expect(getOptions).toHaveBeenCalledTimes(2);
    });

    test('busy metadata preserves cached dictionaries and entries and recovers on publication', async () => {
        const controller = createRefreshController();
        const dictionaries = Reflect.get(controller, '_dictionaries');
        const entries = [{cleanup: vi.fn()}];
        Reflect.set(controller, '_dictionaryEntries', entries);
        const busy = ExtensionError.deserialize(JSON.parse(JSON.stringify(ExtensionError.serialize(createDictionaryImportBusyError('getDictionaryInfoOffscreen')))));
        const getDictionaryInfo = vi.fn().mockRejectedValueOnce(busy).mockResolvedValueOnce([{title: 'New dictionary'}]);
        const updateEntries = vi.fn().mockResolvedValue(void 0);
        Reflect.set(controller, '_settingsController', {...Reflect.get(controller, '_settingsController'), getDictionaryInfo});
        Reflect.set(controller, '_updateEntries', updateEntries);
        const logError = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            controller._onDatabaseUpdatedEvent({type: 'dictionary', cause: 'import'});
            await vi.waitFor(() => { expect(getDictionaryInfo).toHaveBeenCalledOnce(); });
            const busyGeneration = Reflect.get(controller, '_databaseStateToken');
            expect(busyGeneration).not.toBeNull();
            expect(Reflect.get(controller, '_entriesUpdateToken')).toBe(busyGeneration);
            expect(Reflect.get(controller, '_dictionaries')).toBe(dictionaries);
            expect(Reflect.get(controller, '_dictionaryEntries')).toBe(entries);
            expect(entries[0].cleanup).not.toHaveBeenCalled();
            expect(updateEntries).not.toHaveBeenCalled();
            expect(logError).not.toHaveBeenCalled();
            controller._onDatabaseUpdatedEvent({type: 'dictionary', cause: 'import'});
            await vi.waitFor(() => { expect(updateEntries).toHaveBeenCalledOnce(); });
            expect(Reflect.get(controller, '_dictionaries')).toStrictEqual([{title: 'New dictionary'}]);
            expect(Reflect.get(controller, '_databaseStateToken')).not.toBe(busyGeneration);
        } finally {
            logError.mockRestore();
        }
    });

    test.each(['plain-message', 'unknown-code'])('reports %s metadata failure instead of treating it as busy', async (kind) => {
        const controller = createRefreshController();
        const failure = kind === 'plain-message' ? new Error(createDictionaryImportBusyError('getDictionaryInfoOffscreen').message) : new ExtensionError('Corrupt metadata');
        if (failure instanceof ExtensionError) { failure.data = {code: 'CORRUPT_METADATA'}; }
        Reflect.set(controller, '_settingsController', {...Reflect.get(controller, '_settingsController'), getDictionaryInfo: vi.fn().mockRejectedValueOnce(failure)});
        const logError = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await controller._onDatabaseUpdated();
            expect(logError).toHaveBeenCalledExactlyOnceWith(failure);
            expect(Reflect.get(controller, '_dictionaries')).toBeNull();
        } finally {
            logError.mockRestore();
        }
    });

    test('reordering replaces the entry array after cleaning each existing entry once', () => {
        const controller = createRefreshController();
        const cleanup = vi.fn();
        const oldEntry = {dictionaryTitle: 'Dictionary', updateDownloadUrl: null, databaseCounts: null, cleanup};
        Reflect.set(controller, '_dictionaryEntries', [oldEntry]);
        Reflect.set(controller, '_dictionaryModalBody', {scrollTop: 12, scroll: vi.fn()});
        Reflect.set(controller, '_createDictionaryEntry', vi.fn(() => {
            /** @type {any[]} */ (Reflect.get(controller, '_dictionaryEntries')).push({dictionaryTitle: 'Dictionary'});
        }));

        controller._updateCurrentEntries(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{name: 'Dictionary'}]})));

        expect(cleanup).toHaveBeenCalledOnce();
        expect(Reflect.get(controller, '_dictionaryEntries')).toHaveLength(1);
    });
});


test('concurrent dictionary refreshes cannot remove the next installed entry using the same stale index', async () => {
    const options = {profiles: [{id: 'profile-a',
        options: {dictionaries: [
            {name: 'Deleted', alias: 'Deleted', enabled: true},
            {name: 'JMdict', alias: 'Mine', enabled: true},
        ]}}]};
    /** @type {import('core').DeferredPromiseDetails<void>} */
    const entered = deferPromise();
    /** @type {import('core').DeferredPromiseDetails<void>} */
    const resume = deferPromise();
    const getOptionsFull = vi.fn(async () => structuredClone(options));
    const modifyGlobalSettings = vi.fn(async (/** @type {import('settings-modifications').Modification[]} */ modifications) => {
        entered.resolve();
        await resume.promise;
        for (const modification of modifications) {
            if (modification.action !== 'removeDictionaryByName') { throw new Error('Unexpected modification'); }
            const dictionaries = options.profiles[0].options.dictionaries;
            for (let i = dictionaries.length - 1; i >= 0; --i) {
                if (dictionaries[i].name === modification.name) { dictionaries.splice(i, 1); }
            }
        }
        return [];
    });
    const settings = /** @type {any} */ ({getOptionsFull, modifyGlobalSettings});
    const installed = /** @type {any} */ ([{title: 'JMdict', styles: ''}]);
    const first = DictionaryController.ensureDictionarySettings(settings, installed, void 0, true, false);
    await entered.promise;
    const second = DictionaryController.ensureDictionarySettings(settings, installed, void 0, true, false);
    await Promise.resolve();
    expect(getOptionsFull).toHaveBeenCalledOnce();
    resume.resolve();
    await Promise.all([first, second]);
    expect(modifyGlobalSettings).toHaveBeenCalledOnce();
    expect(options.profiles[0].options.dictionaries).toEqual([{name: 'JMdict', alias: 'Mine', enabled: true}]);
});

test('options changes update dictionary warnings without a second preview refresh', async () => {
    const options = {dictionaries: [{name: 'JMdict', enabled: true}]};
    const warning = {hidden: false};
    const count = {textContent: ''};
    const trigger = vi.fn();
    const controller = Object.assign(Object.create(DictionaryController.prototype), {
        _settingsController: {
            getOptionsContext: () => ({index: 0, profileId: 'profile-a'}),
            getOptions: () => Promise.resolve(options),
            trigger,
        },
        _dictionaries: [{title: 'JMdict'}],
        _dictionaryEntries: [],
        _noDictionariesEnabledWarnings: [warning],
        _dictionaryEnabledCountNode: count,
        _allCheckbox: {checked: false},
        _updateMainDictionarySelectOptions: vi.fn(),
        _updateDictionaryEntryCount: vi.fn(),
        _dictionaryInstallCountNode: null,
        _noDictionariesInstalledWarnings: [],
        _createDictionaryEntry: vi.fn(),
    });
    const refreshed = vi.spyOn(controller, '_refreshEntriesAfterOptionsChanged');

    controller._onOptionsChanged({options});
    await refreshed.mock.results[0].value;
    expect(controller._createDictionaryEntry).toHaveBeenCalledOnce();
    expect(warning.hidden).toBe(true);
    expect(count.textContent).toBe('1');
    expect(trigger).not.toHaveBeenCalled();

    await controller.updateDictionariesEnabled();
    expect(trigger).toHaveBeenCalledOnce();
    expect(trigger).toHaveBeenCalledWith('dictionaryEnabled', {});
});

test('a late enabled-count refresh cannot overwrite a newer dictionary toggle', async () => {
    const previous = deferPromise();
    const current = deferPromise();
    const render = vi.fn();
    const controller = Object.assign(Object.create(DictionaryController.prototype), {
        _settingsController: {
            getOptionsContext: () => ({index: 0, profileId: 'profile-a'}),
            getOptions: vi.fn().mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise),
        },
        _updateDictionariesEnabledWarnings: render,
    });
    const pending = controller.updateDictionariesEnabled();
    const fresh = controller.updateDictionariesEnabled();
    const latest = {dictionaries: [{name: 'Book', enabled: true}]};
    current.resolve(latest);
    await fresh;
    previous.resolve({dictionaries: [{name: 'Book', enabled: false}]});
    await pending;
    expect(render).toHaveBeenCalledExactlyOnceWith(latest);
});
