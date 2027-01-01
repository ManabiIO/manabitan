/* Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later */

import {describe, expect, test, vi} from 'vitest';
import {arrayBufferDigest} from '../ext/js/core/utilities.js';
import {Backend} from '../ext/js/background/backend.js';
import {SettingsController} from '../ext/js/pages/settings/settings-controller.js';
import {DictionaryController, DictionaryImportTimeoutError} from '../ext/js/pages/settings/dictionary-controller.js';
import {DictionaryImportController} from '../ext/js/pages/settings/dictionary-import-controller.js';

/**
 * @param {string} title
 * @returns {import('dictionary-importer').Summary}
 */
function importSummary(title) {
    return /** @type {import('dictionary-importer').Summary} */ (/** @type {unknown} */ ({title, revision: '1', version: 3, importDate: 0, prefixWildcardsSupported: false, sequenced: false, styles: ''}));
}

describe('dictionary settings producers through the real options queue', () => {
    /** @returns {Promise<{backend: Backend, settingsController: SettingsController, installed: string[], dictionaryDatabase: {getDictionaryInfo: ReturnType<typeof vi.fn>}}>} */
    async function createHarness() {
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profileCurrent: 0,
            profiles: [
                {id: 'profile-a', name: 'A', conditionGroups: [], options: {dictionaries: [], general: {mainDictionary: 'Old', sortFrequencyDictionary: null}}},
                {id: 'profile-b', name: 'B', conditionGroups: [], options: {dictionaries: [], general: {mainDictionary: '', sortFrequencyDictionary: null}}},
            ],
        }));
        Reflect.set(backend, '_options', options);
        Reflect.set(backend, '_optionsUtil', {createValidatingProxy: (/** @type {import('settings').Options} */ value) => value});
        Reflect.set(backend, '_profileConditionsSchemaCache', []);
        Reflect.set(backend, '_applyOptions', vi.fn());
        Reflect.set(backend, '_clearProfileConditionsSchemaCache', vi.fn());
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        /** @type {string[]} */
        const installed = [];
        const dictionaryDatabase = {getDictionaryInfo: vi.fn(async () => installed.map((title) => ({title})))};
        Reflect.set(backend, '_dictionaryDatabase', dictionaryDatabase);
        Reflect.set(backend, '_saveOptions', async (_source, nextOptions) => { Reflect.set(backend, '_options', nextOptions); });
        const application = {
            on: vi.fn(),
            api: {
                optionsGetFull: async () => structuredClone(await backend._onApiOptionsGetFull(undefined, /** @type {chrome.runtime.MessageSender} */ (/** @type {unknown} */ ({})))),
                modifySettings: async (/** @type {import('settings-modifications').ScopedModification[]} */ targets, /** @type {string} */ source) => structuredClone(await backend._onApiModifySettings({targets: structuredClone(targets), source}, /** @type {chrome.runtime.MessageSender} */ (/** @type {unknown} */ ({})))),
            },
        };
        const settingsController = new SettingsController(/** @type {import('../ext/js/application.js').Application} */ (/** @type {unknown} */ (application)));
        Reflect.set(settingsController, '_source', 'queue-producer-test');
        Reflect.set(settingsController, '_profileId', 'profile-a');
        return {backend, settingsController, installed, dictionaryDatabase};
    }

    test.each(['update', 'add', 'remove', 'timeout', 'reinstalled', 'changed-token', 'changed-digest', 'failed', 'staged', 'unchanged'])('same-title replacement styles follow the verified installation (%s)', async (scenario) => {
        const {backend, settingsController, dictionaryDatabase} = await createHarness();
        const original = {...importSummary('Book'), storageGenerationId: 'original', styles: scenario === 'add' ? '' : '.old {}'};
        const published = {
            ...original,
            importSuccess: true,
            sourceTitle: 'Book',
            storageGenerationId: 'published',
            previousStylesDigest: await arrayBufferDigest('SHA-256', new TextEncoder().encode(original.styles).buffer),
            updateSessionToken: 'attempt',
            styles: scenario === 'remove' ? '' : '.new {}',
        };
        if (scenario === 'unchanged') {
            published.styles = original.styles;
            Reflect.deleteProperty(published, 'previousStylesDigest');
        }
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        const row = DictionaryController.createDefaultDictionarySettings('Book', true, original.styles);
        initial.profiles[0].options.dictionaries = [
            {...row, alias: 'Primary', allowSecondarySearches: true},
            {...row, alias: 'Secondary', enabled: false, definitionsCollapsible: 'expanded'},
            {...row, alias: 'Custom', styles: '.user {}'},
            {...row, name: 'Book 2'},
        ];
        initial.profiles[1].options.dictionaries = [{...row, enabled: false}];
        if (scenario === 'add') { Reflect.deleteProperty(initial.profiles[1].options.dictionaries[0], 'styles'); }
        const expected = structuredClone(initial);
        const live = {...published};
        if (scenario === 'reinstalled') { live.storageGenerationId = 'another'; }
        if (scenario === 'changed-token') { live.updateSessionToken = 'another'; }
        if (scenario === 'changed-digest') { live.previousStylesDigest = '0'.repeat(64); }
        if (scenario === 'failed') { live.importSuccess = false; }
        if (scenario === 'staged') { Reflect.set(live, 'transientUpdateStage', 'staging'); }
        dictionaryDatabase.getDictionaryInfo.mockResolvedValue([live]);
        Reflect.set(settingsController.application.api, 'getDictionaryInfo', async () => [published]);
        const refresh = vi.spyOn(settingsController, 'refresh').mockResolvedValue(void 0);
        const controller = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
        Object.assign(controller, {_settingsController: settingsController, _createUpdateImportToken: () => 'attempt'});
        const ok = scenario !== 'timeout';
        vi.spyOn(settingsController, 'importDictionaryFromUrl').mockResolvedValue({
            ok,
            errors: ok ? [] : [new DictionaryImportTimeoutError('Import timed out')],
            importedTitles: ok ? ['Book'] : [],
        });
        await controller._runReplacement(original, 'https://example.test/book.mdx');
        const shouldChange = ['update', 'add', 'remove', 'timeout'].includes(scenario);
        if (shouldChange) {
            expected.profiles[0].options.dictionaries[0].styles = published.styles;
            expected.profiles[0].options.dictionaries[1].styles = published.styles;
            expected.profiles[1].options.dictionaries[0].styles = published.styles;
        }
        expect(await settingsController.getOptionsFull()).toEqual(expected);
        expect(refresh).toHaveBeenCalledTimes(shouldChange ? 1 : 0);
    });

    test('a retry finishes a failed CSS save before replacing the published generation again', async () => {
        const {backend, settingsController, dictionaryDatabase} = await createHarness();
        const original = {...importSummary('Book'), storageGenerationId: 'original', styles: '.old {}'};
        const published = {
            ...original,
            importSuccess: true,
            sourceTitle: 'Book',
            storageGenerationId: 'published',
            updateSessionToken: 'first',
            styles: '.new {}',
            previousStylesDigest: await arrayBufferDigest('SHA-256', new TextEncoder().encode(original.styles).buffer),
        };
        const retried = {...published, storageGenerationId: 'retry', updateSessionToken: 'second', previousStylesDigest: void 0};
        const row = DictionaryController.createDefaultDictionarySettings('Book', true, original.styles);
        const custom = {...row, alias: 'Custom', styles: '.user {}'};
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        initial.profiles[0].options.dictionaries = [row, custom];
        const save = vi.spyOn(backend, '_saveOptions').mockRejectedValueOnce(new Error('Storage unavailable'));
        dictionaryDatabase.getDictionaryInfo.mockResolvedValue([published]);
        Reflect.set(settingsController.application.api, 'getDictionaryInfo', vi.fn().mockResolvedValueOnce([published]).mockResolvedValue([retried]));
        vi.spyOn(settingsController, 'refresh').mockResolvedValue(void 0);
        vi.spyOn(settingsController, 'importDictionaryFromUrl').mockResolvedValue({ok: true, errors: [], importedTitles: ['Book']});
        const controller = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
        Object.assign(controller, {_settingsController: settingsController, _createUpdateImportToken: vi.fn().mockReturnValueOnce('first').mockReturnValue('second')});
        const url = 'https://example.test/book.mdx';
        await expect(controller._runReplacement(original, url)).rejects.toThrow('Storage unavailable');
        expect((await settingsController.getOptionsFull()).profiles[0].options.dictionaries).toEqual([row, custom]);
        await controller._runReplacement(published, url);
        expect((await settingsController.getOptionsFull()).profiles[0].options.dictionaries).toEqual([{...row, styles: published.styles}, custom]);
        expect(save).toHaveBeenCalledTimes(2);
    });

    test('profile reorder ahead of an identity-targeted frontend producer cannot retarget the mutation', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('JMdict');
        const reorder = backend._modifySettings([{
            action: 'swapProfiles', profileId1: 'profile-a', profileId2: 'profile-b', scope: 'global', optionsContext: null,
        }], 'reorder');
        const ensure = settingsController.modifyGlobalSettings([{
            action: 'ensureDictionary', profileId: 'profile-a', item: {name: 'JMdict', alias: 'JMdict', enabled: true},
        }]);
        await Promise.all([reorder, ensure]);
        const profiles = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options'))).profiles;
        expect(profiles.find(({id}) => id === 'profile-a')?.options.dictionaries).toEqual([{name: 'JMdict', alias: 'JMdict', enabled: true}]);
        expect(profiles.find(({id}) => id === 'profile-b')?.options.dictionaries).toEqual([]);
    });

    test('import enablement and dictionary writes follow the selected profile ID when its index and snapshot are stale', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Imported');
        const staleOptions = await settingsController.getOptionsFull();
        await backend._modifySettings([{
            action: 'swapProfiles', profileId1: 'profile-a', profileId2: 'profile-b', scope: 'global', optionsContext: null,
        }], 'queued-reorder');
        Reflect.set(settingsController, '_profileIndex', 1);
        Reflect.set(settingsController, '_profileId', 'profile-b');
        const application = /** @type {import('../ext/js/application.js').Application} */ (Reflect.get(settingsController, '_application'));
        application.api.optionsGetFull = async () => staleOptions;

        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        const addImportSettings = Reflect.get(importer, '_addDictionarySettings');
        await expect(addImportSettings.call(importer, importSummary('Imported'), null)).resolves.toEqual([]);

        const profiles = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options'))).profiles;
        expect(profiles.find(({id}) => id === 'profile-b')?.options.dictionaries).toMatchObject([{name: 'Imported', enabled: true}]);
        expect(profiles.find(({id}) => id === 'profile-a')?.options.dictionaries).toMatchObject([{name: 'Imported', enabled: false}]);
    });

    test.each(/** @type {[string, unknown[]][]} */ ([
        ['missing', [{name: 'A', options: {dictionaries: [], general: {}}}, {id: 'profile-b', options: {dictionaries: [], general: {}}}]],
        ['duplicate', [{id: 'profile-a', options: {dictionaries: [], general: {}}}, {id: 'profile-a', options: {dictionaries: [], general: {}}}]],
    ]))('identity-targeted frontend producer fails closed for a %s profile ID', async (_kind, profilesValue) => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('JMdict');
        const profiles = /** @type {{id?: string, options: {dictionaries: unknown[]}}[]} */ (profilesValue);
        Reflect.set(backend, '_options', {profileCurrent: 0, profiles});
        const [result] = await settingsController.modifyGlobalSettings([{
            action: 'ensureDictionary', profileId: 'profile-a', item: {name: 'JMdict', alias: 'JMdict', enabled: true},
        }]);
        expect(result).toHaveProperty('error.message', 'Profile identity changed; reload settings and try again');
        expect(profiles.every(({options}) => options.dictionaries.length === 0)).toBe(true);
    });

    test('conditional selector updates preserve a newer user choice and enabled updates find the same alias after reorder', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Imported');
        const initial = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        initial.profiles[0].options.dictionaries = [
            {...DictionaryController.createDefaultDictionarySettings('Imported', false, ''), alias: 'Keep'},
            {...DictionaryController.createDefaultDictionarySettings('Imported', true, ''), alias: 'Second'},
        ];
        const newerSelector = settingsController.modifyGlobalSettings([{
            action: 'set', path: 'profiles[0].options.general.mainDictionary', value: 'User choice',
        }]);
        const reorderedEnabled = settingsController.modifyGlobalSettings([{
            action: 'splice',
            path: 'profiles[0].options.dictionaries',
            start: 0,
            deleteCount: 2,
            items: [
                {...DictionaryController.createDefaultDictionarySettings('Imported', true, ''), alias: 'Second'},
                {...DictionaryController.createDefaultDictionarySettings('Imported', false, ''), alias: 'Keep'},
            ],
        }]);
        const conditionalSelector = settingsController.modifyGlobalSettings([{
            action: 'setDictionarySelector', profileId: 'profile-a', selector: 'mainDictionary', expectedValue: 'Old', value: 'Imported',
        }]);
        const enableByIdentity = settingsController.modifyGlobalSettings([{
            action: 'setDictionaryEnabled', profileId: 'profile-a', name: 'Imported', alias: 'Keep', value: true,
        }]);
        await Promise.all([newerSelector, reorderedEnabled, conditionalSelector, enableByIdentity]);
        const profileA = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options'))).profiles[0];
        expect(profileA.options.general.mainDictionary).toBe('User choice');
        expect(profileA.options.dictionaries).toMatchObject([
            {name: 'Imported', alias: 'Second', enabled: true},
            {name: 'Imported', alias: 'Keep', enabled: true},
        ]);
    });

    test('import selector replacement does not overwrite a newer queued user choice', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Imported');
        /** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0].options.general.popupBlurByFrequencyDictionary = 'Old';
        const staleOptions = await settingsController.getOptionsFull();
        staleOptions.profiles[0].options.general.mainDictionary = 'Old';
        const application = /** @type {import('../ext/js/application.js').Application} */ (Reflect.get(settingsController, '_application'));
        application.api.optionsGetFull = async () => {
            await settingsController.modifyGlobalSettings([
                {action: 'set', path: 'profiles[0].options.general.mainDictionary', value: 'User choice'},
                {action: 'set', path: 'profiles[0].options.general.popupBlurByFrequencyDictionary', value: 'User frequency choice'},
            ]);
            return structuredClone(staleOptions);
        };
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);

        await expect(Reflect.get(importer, '_addDictionarySettings').call(importer, {...importSummary('Imported'), sourceTitle: 'Old'}, null))
            .resolves.toEqual([]);
        const current = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        expect(current.profiles[0].options.general.mainDictionary).toBe('User choice');
        expect(current.profiles[0].options.general.popupBlurByFrequencyDictionary).toBe('User frequency choice');
    });

    test.each(['selector-only', 'captured-rows', 'read-failure'])('dictionary title updates migrate the popup blur selector with %s settings', async (settingsState) => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Updated frequency');
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        for (const {options} of initial.profiles) {
            options.general.popupBlurByFrequencyDictionary = 'Old frequency';
            options.general.mainDictionary = '';
        }
        const source = DictionaryController.createDefaultDictionarySettings('Old frequency', true, '');
        const captured = settingsState === 'selector-only' ?
            null :
            Object.fromEntries(initial.profiles.map(({id, options}) => {
                options.dictionaries = [structuredClone(source)];
                return [id, [{...source, index: 0}]];
            }));
        if (settingsState === 'read-failure') {
            vi.spyOn(settingsController, 'getOptionsFull').mockRejectedValue(new Error('temporary options read failure'));
        }
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);

        await expect(importer._addDictionarySettings({...importSummary('Updated frequency'), sourceTitle: 'Old frequency'}, captured)).resolves.toEqual([]);

        const saved = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        expect(saved.profiles.map(({options}) => options.general.popupBlurByFrequencyDictionary)).toEqual(['Updated frequency', 'Updated frequency']);
    });

    test.each(['delete', 'rollback', 'purge'])('%s cleanup clears removed popup blur selectors while preserving reinstalls and newer choices', async (operation) => {
        for (const state of ['removed', 'reinstalled', 'new-choice']) {
            const {backend, settingsController, installed} = await createHarness();
            const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
            for (const {options} of initial.profiles) {
                options.general.mainDictionary = '';
                options.general.popupBlurByFrequencyDictionary = 'Removed frequency';
            }
            const snapshot = await settingsController.getOptionsFull();
            if (state === 'reinstalled') { installed.push('Removed frequency'); }
            if (state === 'new-choice') {
                await settingsController.modifyGlobalSettings([{
                    action: 'set', path: 'profiles[0].options.general.popupBlurByFrequencyDictionary', value: 'User choice',
                }]);
            }
            vi.spyOn(settingsController, 'getOptionsFull').mockResolvedValue(snapshot);
            if (operation === 'delete') {
                const controller = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
                Reflect.set(controller, '_settingsController', settingsController);
                await controller._deleteDictionarySettings('Removed frequency');
            } else {
                const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
                Reflect.set(importer, '_settingsController', settingsController);
                const errors = operation === 'rollback' ? await importer._removeDictionarySettingsByName('Removed frequency') : await importer._clearDictionarySettings();
                expect(errors).toEqual([]);
            }
            const saved = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
            expect(saved.profiles.map(({options}) => options.general.popupBlurByFrequencyDictionary)).toEqual(
                state === 'reinstalled' ? ['Removed frequency', 'Removed frequency'] : [state === 'new-choice' ? 'User choice' : null, null],
            );
        }
    });

    test('selected import enables a disabled row inserted by an earlier queued refresh', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Queued import');
        const staleOptions = await settingsController.getOptionsFull();
        await settingsController.modifyGlobalSettings([{
            action: 'ensureDictionary',
            profileId: 'profile-a',
            item: DictionaryController.createDefaultDictionarySettings('Queued import', false, ''),
        }]);
        const application = /** @type {import('../ext/js/application.js').Application} */ (Reflect.get(settingsController, '_application'));
        application.api.optionsGetFull = async () => staleOptions;
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);

        await expect(Reflect.get(importer, '_addDictionarySettings').call(importer, importSummary('Queued import'), null)).resolves.toEqual([]);
        const current = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        expect(current.profiles[0].options.dictionaries).toEqual([
            DictionaryController.createDefaultDictionarySettings('Queued import', true, ''),
        ]);
    });

    test('delete cleanup keeps selectors when the same title has already been reinstalled', async () => {
        const {backend, settingsController, installed, dictionaryDatabase} = await createHarness();
        installed.push('Reinstalled');
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        options.profiles[0].options.dictionaries = [];
        options.profiles[0].options.general.mainDictionary = 'Reinstalled';
        options.profiles[0].options.general.sortFrequencyDictionary = 'Reinstalled';
        const controller = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
        Reflect.set(controller, '_settingsController', settingsController);

        await expect(controller._deleteDictionarySettings('Reinstalled')).resolves.toBeUndefined();
        const current = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        expect(current.profiles[0].options.dictionaries).toEqual([]);
        expect(current.profiles[0].options.general.mainDictionary).toBe('Reinstalled');
        expect(current.profiles[0].options.general.sortFrequencyDictionary).toBe('Reinstalled');
        expect(dictionaryDatabase.getDictionaryInfo).toHaveBeenCalledOnce();
    });

    test('import cleanup keeps selector-only references when the same title has already been reinstalled', async () => {
        const {backend, settingsController, installed, dictionaryDatabase} = await createHarness();
        installed.push('Reinstalled');
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        options.profiles[0].options.dictionaries = [];
        options.profiles[0].options.general.mainDictionary = 'Reinstalled';
        options.profiles[0].options.general.sortFrequencyDictionary = 'Reinstalled';
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);

        await expect(importer._removeDictionarySettingsByName('Reinstalled')).resolves.toEqual([]);
        const current = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        expect(current.profiles[0].options.dictionaries).toEqual([]);
        expect(current.profiles[0].options.general.mainDictionary).toBe('Reinstalled');
        expect(current.profiles[0].options.general.sortFrequencyDictionary).toBe('Reinstalled');
        expect(dictionaryDatabase.getDictionaryInfo).toHaveBeenCalledOnce();
    });

    test('delete producer surfaces errors for ambiguous profile IDs without clearing either selector', async () => {
        const {backend, settingsController} = await createHarness();
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profileCurrent: 0,
            profiles: [
                {id: 'profile-a', name: 'A', conditionGroups: [], options: {dictionaries: [], general: {mainDictionary: 'Deleted', sortFrequencyDictionary: null}}},
                {id: 'profile-a', name: 'A duplicate', conditionGroups: [], options: {dictionaries: [], general: {mainDictionary: 'Deleted', sortFrequencyDictionary: null}}},
            ],
        }));
        Reflect.set(backend, '_options', options);
        const controller = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
        Reflect.set(controller, '_settingsController', settingsController);
        await expect(controller._deleteDictionarySettings('Deleted')).rejects.toThrow('Profile identity changed');
        expect(options.profiles.every(({options: profileOptions}) => profileOptions.general.mainDictionary === 'Deleted')).toBe(true);
    });

    test('reconciliation propagates ambiguous profile target errors', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('JMdict');
        Reflect.set(backend, '_options', {
            profileCurrent: 0,
            profiles: [
                {id: 'profile-a', name: 'A', conditionGroups: [], options: {dictionaries: [], general: {mainDictionary: '', sortFrequencyDictionary: null}}},
                {id: 'profile-a', name: 'A duplicate', conditionGroups: [], options: {dictionaries: [], general: {mainDictionary: '', sortFrequencyDictionary: null}}},
            ],
        });
        const optionsSnapshot = await settingsController.getOptionsFull();
        await expect(DictionaryController.ensureDictionarySettings(settingsController, [importSummary('JMdict')], optionsSnapshot, true, false))
            .rejects.toThrow('Profile identity changed');
    });

    test('stale installed snapshot cannot recreate settings after the dictionary was deleted', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Removed');
        const staleOptions = structuredClone(await settingsController.getOptionsFull());
        const staleInstalled = [importSummary('Removed')];
        installed.splice(0);

        await settingsController.modifyGlobalSettings([{
            action: 'removeDictionaryByName', profileId: 'profile-a', name: 'Removed',
        }]);
        await DictionaryController.ensureDictionarySettings(settingsController, staleInstalled, staleOptions, true, false);

        const current = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        expect(current.profiles.every(({options}) => options.dictionaries.every(({name}) => name !== 'Removed'))).toBe(true);
    });

    test('replacement restores captured rows only when pruned, keeps live preferences, and is repeatable', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Fresh title');
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        options.profiles[0].options.dictionaries = /** @type {import('settings').DictionaryOptions[]} */ (/** @type {unknown} */ ([
            {name: 'Unrelated', alias: 'Unrelated', enabled: true},
            {name: 'Fresh title', alias: 'Keep', enabled: true, custom: 'newer target'},
            {name: 'Fresh title', alias: 'Added later', enabled: false, custom: 'new alias'},
        ]));
        options.profiles[1].options.dictionaries = /** @type {import('settings').DictionaryOptions[]} */ (/** @type {unknown} */ ([
            {name: 'Old title', alias: 'Old title', enabled: false, custom: 'newer live'},
            {name: 'Fresh title', alias: 'Keep live', enabled: true, custom: 'preserve live'},
        ]));
        Reflect.set(settingsController, '_profileId', 'profile-b');
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        const addImportSettings = Reflect.get(importer, '_addDictionarySettings');
        const captured = /** @type {import('settings-controller').ProfilesDictionarySettings} */ (/** @type {unknown} */ ({
            'profile-a': [
                {name: 'Old title', alias: 'Old title', enabled: false, custom: 'captured primary', index: 1},
                {name: 'Old title', alias: 'Keep', enabled: false, custom: 'stale alias', index: 2},
            ],
            'profile-b': [
                {name: 'Old title', alias: 'Old title', enabled: false, custom: 'stale live', index: 0},
            ],
        }));

        await expect(addImportSettings.call(importer, importSummary('Fresh title'), captured)).resolves.toEqual([]);
        await expect(addImportSettings.call(importer, importSummary('Fresh title'), captured)).resolves.toEqual([]);

        const result = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        expect(result.profiles[0].options.dictionaries).toEqual([
            {name: 'Unrelated', alias: 'Unrelated', enabled: true},
            {name: 'Fresh title', alias: 'Fresh title', enabled: false, custom: 'captured primary', styles: ''},
            {name: 'Fresh title', alias: 'Keep', enabled: true, custom: 'newer target'},
            {name: 'Fresh title', alias: 'Added later', enabled: false, custom: 'new alias'},
        ]);
        expect(result.profiles[1].options.dictionaries).toEqual([
            {name: 'Fresh title', alias: 'Fresh title', enabled: false, custom: 'newer live', styles: ''},
            {name: 'Fresh title', alias: 'Keep live', enabled: true, custom: 'preserve live'},
        ]);
        expect(result.profiles.flatMap(({options: profileOptions}) => profileOptions.dictionaries.map(({name}) => name)))
            .toEqual(['Unrelated', 'Fresh title', 'Fresh title', 'Fresh title', 'Fresh title', 'Fresh title']);
    });

    test('settings-read exhaustion during replacement recovers captured preferences before cleanup and refresh', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Old title');
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        options.profiles[0].options.dictionaries = [
            {name: 'Old title', alias: 'Jitendex', enabled: true, allowSecondarySearches: true, definitionsCollapsible: 'collapsed', partsOfSpeechFilter: false, useDeinflections: true},
            {name: 'Old title', alias: 'Second copy', enabled: false, allowSecondarySearches: false, definitionsCollapsible: 'expanded', partsOfSpeechFilter: false, useDeinflections: true},
        ];
        options.profiles[0].options.general.mainDictionary = 'Old title';
        options.profiles[1].options.dictionaries = [
            {name: 'Old title', alias: 'Quiet copy', enabled: false, allowSecondarySearches: false, definitionsCollapsible: 'expanded', partsOfSpeechFilter: false, useDeinflections: true},
        ];
        options.profiles[1].options.general.sortFrequencyDictionary = 'Old title';
        for (const profile of options.profiles) {
            profile.options.anki = /** @type {import('settings').AnkiOptions} */ (/** @type {unknown} */ ({cardFormats: []}));
        }
        Reflect.set(Reflect.get(backend, '_optionsUtil'), 'validate', vi.fn());

        const captured = /** @type {import('settings-controller').ProfilesDictionarySettings} */ (/** @type {unknown} */ ({
            'profile-a': [
                {name: 'Old title', alias: 'Jitendex', enabled: true, allowSecondarySearches: true, definitionsCollapsible: 'collapsed', partsOfSpeechFilter: false, useDeinflections: true, index: 0},
                {name: 'Old title', alias: 'Second copy', enabled: false, allowSecondarySearches: false, definitionsCollapsible: 'expanded', partsOfSpeechFilter: false, useDeinflections: true, index: 1},
            ],
            'profile-b': [{name: 'Old title', alias: 'Quiet copy', enabled: false, allowSecondarySearches: false, definitionsCollapsible: 'expanded', partsOfSpeechFilter: false, useDeinflections: true, index: 0}],
        }));
        let injectedReadFailures = 0;
        let fallbackQueued = false;
        /** @type {string[]} */
        const operationSequence = [];
        const originalModifyGlobalSettings = settingsController.modifyGlobalSettings.bind(settingsController);
        vi.spyOn(settingsController, 'modifyGlobalSettings').mockImplementation(async (targets) => {
            if (targets.some(({action}) => action === 'replaceDictionaryName')) {
                fallbackQueued = true;
                operationSequence.push('replacement-fallback');
            }
            return await originalModifyGlobalSettings(targets);
        });
        vi.spyOn(settingsController, 'getOptionsFull').mockImplementation(async () => {
            if (!fallbackQueued) {
                ++injectedReadFailures;
                throw new Error(`transient options read failure ${injectedReadFailures}`);
            }
            return await backend._onApiOptionsGetFull(undefined, /** @type {chrome.runtime.MessageSender} */ (/** @type {unknown} */ ({})));
        });

        const replacementCutover = vi.fn(async () => {
            // Model the completed storage title cutover: only the new title is
            // installed by the time settings publication begins.
            installed.splice(installed.indexOf('Old title'), 1, 'Fresh title');
        });
        const databaseRefresh = vi.fn(async () => {
            operationSequence.push('refresh');
            await DictionaryController.ensureDictionarySettings(
                settingsController,
                [importSummary('Fresh title')],
                undefined,
                true,
                false,
            );
        });
        const application = /** @type {import('../ext/js/application.js').Application} */ (Reflect.get(settingsController, '_application'));
        application.api.replaceDictionaryTitle = replacementCutover;
        application.api.triggerDatabaseUpdated = databaseRefresh;
        application.api.setAllSettings = async (value, source) => await backend._onApiSetAllSettings({value, source}, /** @type {chrome.runtime.MessageSender} */ (/** @type {unknown} */ ({})));

        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        Reflect.set(importer, '_recordImportLocalPhase', vi.fn());
        Reflect.set(importer, '_recordImportDebugSnapshot', vi.fn());
        Reflect.set(importer, '_isImportRunCurrent', () => true);
        Reflect.set(importer, '_verifyImportedDictionaryVisible', vi.fn().mockResolvedValue(void 0));
        const removeOldSettings = vi.spyOn(importer, '_removeDictionarySettingsByName');
        removeOldSettings.mockImplementation(async (title) => {
            operationSequence.push('cleanup');
            return await DictionaryImportController.prototype._removeDictionarySettingsByName.call(importer, title);
        });
        const finalize = Reflect.get(importer, '_finalizeImportedDictionaryResult');
        const result = await finalize.call(importer, {
            dictionaryTitle: 'Old title',
            importStartTime: 0,
            importDetails: {replacementDictionaryTitle: 'Old title'},
            importResult: {
                result: /** @type {import('dictionary-importer').Summary} */ (/** @type {unknown} */ ({...importSummary('Fresh title staged'), sourceTitle: 'Fresh title', styles: ''})),
                errors: [],
                debug: /** @type {import('dictionary-importer').ImportDebug} */ (/** @type {unknown} */ ({importerDebug: {phaseTimings: []}})),
            },
            workerImportStartTime: 0,
            workerImportEndTime: 0,
            useImportSession: false,
            finalizeImportSession: false,
            importRunGeneration: 1,
            profilesDictionarySettings: captured,
            localPhaseTimings: [],
            showErrors: false,
        });

        const finalOptions = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        const profileA = finalOptions.profiles.find(({id}) => id === 'profile-a');
        const profileB = finalOptions.profiles.find(({id}) => id === 'profile-b');
        expect({
            cutoverCalls: replacementCutover.mock.calls.length,
            injectedReadFailures,
            fallbackQueued,
            cleanupCalled: removeOldSettings.mock.calls.length,
            refreshCalls: databaseRefresh.mock.calls.length,
            resultErrors: result.errors.map(({message}) => message),
            importedTitle: result.importedTitle,
        }).toEqual({
            cutoverCalls: 1,
            injectedReadFailures: 10,
            fallbackQueued: true,
            cleanupCalled: 1,
            refreshCalls: 1,
            resultErrors: [],
            importedTitle: 'Fresh title',
        });
        expect(operationSequence).toEqual(['replacement-fallback', 'cleanup', 'refresh']);
        expect({
            profileADictionaries: profileA?.options.dictionaries,
            profileAMainDictionary: profileA?.options.general.mainDictionary,
            profileBDictionaries: profileB?.options.dictionaries,
            profileBSortFrequencyDictionary: profileB?.options.general.sortFrequencyDictionary,
        }).toEqual({
            profileADictionaries: [
                expect.objectContaining({
                    name: 'Fresh title', alias: 'Jitendex', enabled: true, allowSecondarySearches: true, definitionsCollapsible: 'collapsed',
                }),
                expect.objectContaining({
                    name: 'Fresh title', alias: 'Second copy', enabled: false, allowSecondarySearches: false, definitionsCollapsible: 'expanded',
                }),
            ],
            profileAMainDictionary: 'Fresh title',
            profileBDictionaries: [expect.objectContaining({
                name: 'Fresh title', alias: 'Quiet copy', enabled: false, allowSecondarySearches: false, definitionsCollapsible: 'expanded',
            })],
            profileBSortFrequencyDictionary: 'Fresh title',
        });
    });

    test('replacement fallback queues captured rows through persistent options-read failures and preserves newer target choices', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Fresh title');
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        options.profiles[0].options.dictionaries = [
            {name: 'Old title', alias: 'Source', enabled: true, allowSecondarySearches: true, definitionsCollapsible: 'collapsed', partsOfSpeechFilter: false, useDeinflections: true},
            {name: 'Fresh title', alias: 'Keep', enabled: false, allowSecondarySearches: false, definitionsCollapsible: 'expanded', partsOfSpeechFilter: false, useDeinflections: true},
        ];
        options.profiles[0].options.general.mainDictionary = 'Old title';
        options.profiles[0].options.general.sortFrequencyDictionary = 'Old title';
        const captured = /** @type {import('settings-controller').ProfilesDictionarySettings} */ (/** @type {unknown} */ ({
            'profile-a': [{name: 'Old title', alias: 'Source', enabled: true, allowSecondarySearches: true, definitionsCollapsible: 'collapsed', partsOfSpeechFilter: false, useDeinflections: true, index: 0}],
        }));
        const originalGetOptionsFull = settingsController.getOptionsFull.bind(settingsController);
        let injectedReadFailures = 0;
        vi.spyOn(settingsController, 'getOptionsFull').mockImplementation(async () => {
            if (injectedReadFailures === 0) {
                await settingsController.modifyGlobalSettings([
                    {action: 'set', path: 'profiles[0].options.general.mainDictionary', value: 'User main choice'},
                    {action: 'set', path: 'profiles[0].options.general.sortFrequencyDictionary', value: 'User frequency choice'},
                    {action: 'set', path: 'profiles[0].options.dictionaries[1].definitionsCollapsible', value: 'not-collapsible'},
                ]);
            }
            ++injectedReadFailures;
            throw new Error('persistent options read failure');
        });
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);

        await expect(Reflect.get(importer, '_addDictionarySettings').call(importer, importSummary('Fresh title'), captured)).resolves.toEqual([]);

        const profile = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options'))).profiles[0];
        expect(injectedReadFailures).toBeGreaterThan(0);
        expect(profile.options.dictionaries).toEqual([
            {name: 'Fresh title', alias: 'Source', enabled: true, allowSecondarySearches: true, definitionsCollapsible: 'collapsed', partsOfSpeechFilter: false, useDeinflections: true, styles: ''},
            {name: 'Fresh title', alias: 'Keep', enabled: false, allowSecondarySearches: false, definitionsCollapsible: 'not-collapsible', partsOfSpeechFilter: false, useDeinflections: true},
        ]);
        expect(profile.options.general.mainDictionary).toBe('User main choice');
        expect(profile.options.general.sortFrequencyDictionary).toBe('User frequency choice');
        settingsController.getOptionsFull = originalGetOptionsFull;
    });

    test('new import keeps the original settings error when options reads fail', async () => {
        const {settingsController} = await createHarness();
        vi.spyOn(settingsController, 'getOptionsFull').mockRejectedValue(new Error('persistent options read failure'));
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);

        const errors = await Reflect.get(importer, '_addDictionarySettings').call(importer, importSummary('New import'), null);
        expect(errors).toHaveLength(1);
        expect(errors[0].message).toBe('Failed to automatically set dictionary settings. A page refresh and manual enabling of the dictionary may be required.');
    });

    test('replacement with no captured profile rows keeps the original settings error', async () => {
        const {settingsController} = await createHarness();
        vi.spyOn(settingsController, 'getOptionsFull').mockRejectedValue(new Error('persistent options read failure'));
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);

        const emptyCapture = /** @type {import('settings-controller').ProfilesDictionarySettings} */ (/** @type {unknown} */ ({}));
        const errors = await Reflect.get(importer, '_addDictionarySettings').call(importer, importSummary('Fresh title'), emptyCapture);
        expect(errors).toHaveLength(1);
        expect(errors[0].message).toBe('Failed to automatically set dictionary settings. A page refresh and manual enabling of the dictionary may be required.');
    });

    test.each([
        ['missing', [{id: 'profile-b', name: 'B', conditionGroups: [], options: {dictionaries: [], general: {mainDictionary: 'Old title', sortFrequencyDictionary: null}}}]],
        ['duplicate', [
            {id: 'profile-a', name: 'A', conditionGroups: [], options: {dictionaries: [{name: 'Old title', alias: 'A', enabled: true}], general: {mainDictionary: 'Old title', sortFrequencyDictionary: null}}},
            {id: 'profile-a', name: 'A duplicate', conditionGroups: [], options: {dictionaries: [{name: 'Old title', alias: 'B', enabled: true}], general: {mainDictionary: 'Old title', sortFrequencyDictionary: null}}},
        ]],
    ])('replacement fallback reports a %s captured profile identity without mutating its rows', async (_kind, profiles) => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Fresh title');
        Reflect.set(backend, '_options', {profileCurrent: 0, profiles});
        vi.spyOn(settingsController, 'getOptionsFull').mockRejectedValue(new Error('persistent options read failure'));
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        const captured = /** @type {import('settings-controller').ProfilesDictionarySettings} */ (/** @type {unknown} */ ({
            'profile-a': [{name: 'Old title', alias: 'Captured', enabled: true, index: 0}],
        }));

        const errors = await Reflect.get(importer, '_addDictionarySettings').call(importer, importSummary('Fresh title'), captured);
        expect(errors.map(({message}) => message).join('; ')).toContain('Profile identity changed');
        expect(profiles.every(({options}) => options.dictionaries.every(({name}) => name === 'Old title'))).toBe(true);
    });

    test.each(['live', 'pruned'])('replacement preserves repeated same-alias source rows when %s', async (sourceState) => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Exact Fresh Title');
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        const sourceRows = /** @type {import('settings').DictionaryOptions[]} */ (/** @type {unknown} */ ([
            {...DictionaryController.createDefaultDictionarySettings('Old Title', false, ''), alias: 'Shared alias', custom: 'first'},
            {...DictionaryController.createDefaultDictionarySettings('Old Title', true, ''), alias: 'Shared alias', custom: 'second'},
        ]));
        options.profiles[0].options.dictionaries = sourceState === 'live' ? structuredClone(sourceRows) : [];
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        const captured = /** @type {import('settings-controller').ProfilesDictionarySettings} */ (/** @type {unknown} */ ({
            'profile-a': sourceRows.map((item, index) => ({...item, index})),
        }));
        const addImportSettings = Reflect.get(importer, '_addDictionarySettings');

        await expect(addImportSettings.call(importer, importSummary('Exact Fresh Title'), captured)).resolves.toEqual([]);
        await expect(addImportSettings.call(importer, importSummary('Exact Fresh Title'), captured)).resolves.toEqual([]);

        const rows = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')))
            .profiles[0].options.dictionaries;
        expect(rows.filter(({name}) => name === 'Exact Fresh Title')).toEqual([
            {...sourceRows[0], name: 'Exact Fresh Title', styles: ''},
            {...sourceRows[1], name: 'Exact Fresh Title', styles: ''},
        ]);
    });

    test('pruned replacement keeps captured multiplicity beyond one initial target occurrence', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Exact Fresh Title');
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')));
        options.profiles[0].options.dictionaries = /** @type {import('settings').DictionaryOptions[]} */ (/** @type {unknown} */ ([
            {...DictionaryController.createDefaultDictionarySettings('Exact Fresh Title', true, ''), alias: 'Shared alias', custom: 'newer target'},
        ]));
        const sourceRows = /** @type {import('settings-controller').ProfileDictionarySettings[]} */ (/** @type {unknown} */ ([
            {...DictionaryController.createDefaultDictionarySettings('Old Title', false, ''), alias: 'Shared alias', custom: 'first', index: 1},
            {...DictionaryController.createDefaultDictionarySettings('Old Title', false, ''), alias: 'Shared alias', custom: 'second', index: 2},
        ]));
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        const addImportSettings = Reflect.get(importer, '_addDictionarySettings');
        await expect(addImportSettings.call(importer, importSummary('Exact Fresh Title'), {
            'profile-a': sourceRows,
        })).resolves.toEqual([]);

        const rows = /** @type {import('settings').Options} */ (/** @type {unknown} */ (Reflect.get(backend, '_options')))
            .profiles[0].options.dictionaries;
        expect(rows).toEqual([
            {...DictionaryController.createDefaultDictionarySettings('Exact Fresh Title', true, ''), alias: 'Shared alias', custom: 'newer target'},
            ...[sourceRows[1]].map(({index: _index, ...item}) => ({...item, name: 'Exact Fresh Title', styles: ''})),
        ]);
    });

    test('stale reconciliation queued behind import does not insert a duplicate', async () => {
        const options = /** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profileCurrent: 0,
            profiles: [{
                id: 'profile-a',
                name: 'A',
                conditionGroups: [],
                options: {dictionaries: [], general: {mainDictionary: '', sortFrequencyDictionary: null}},
            }],
        }));
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_options', options);
        Reflect.set(backend, '_optionsUtil', {createValidatingProxy: (/** @type {import('settings').Options} */ value) => value});
        Reflect.set(backend, '_profileConditionsSchemaCache', []);
        Reflect.set(backend, '_applyOptions', vi.fn());
        Reflect.set(backend, '_clearProfileConditionsSchemaCache', vi.fn());
        let saveCount = 0;
        Reflect.set(backend, '_dictionaryDatabase', {getDictionaryInfo: vi.fn().mockResolvedValue([{title: 'Imported'}])});
        Reflect.set(backend, '_saveOptions', async (_source, nextOptions) => {
            ++saveCount;
            Reflect.set(backend, '_options', nextOptions);
        });

        const application = {
            on: vi.fn(),
            api: {
                optionsGetFull: () => backend._onApiOptionsGetFull(undefined, /** @type {chrome.runtime.MessageSender} */ (/** @type {unknown} */ ({}))),
                modifySettings: (/** @type {import('settings-modifications').ScopedModification[]} */ targets, /** @type {string} */ source) => backend._onApiModifySettings({targets, source}, /** @type {chrome.runtime.MessageSender} */ (/** @type {unknown} */ ({}))),
            },
        };
        const settingsController = new SettingsController(/** @type {import('../ext/js/application.js').Application} */ (/** @type {unknown} */ (application)));
        Reflect.set(settingsController, '_source', 'settings-test');
        Reflect.set(settingsController, '_profileId', 'profile-a');
        const staleOptions = await settingsController.getOptionsFull();

        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        const addImportSettings = Reflect.get(importer, '_addDictionarySettings');
        const importErrors = await addImportSettings.call(importer, importSummary('Imported'), null);

        // This is the actual database refresh reconciliation producer, given
        // an options snapshot captured before the import producer committed.
        const reconciliation = DictionaryController.ensureDictionarySettings(
            settingsController,
            [importSummary('Imported')],
            staleOptions,
            true,
            false,
        );
        await reconciliation;

        const result = /** @type {typeof options} */ (Reflect.get(backend, '_options'));
        expect({saveCount, importErrors}).toEqual({saveCount: 1, importErrors: []});
        expect(result.profiles[0].options.dictionaries.filter(({name}) => name === 'Imported')).toHaveLength(1);
    });

    test('purge cleanup preserves a fresh import and selectors committed after its options snapshot', async () => {
        const {backend, settingsController, installed} = await createHarness();
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        initial.profiles[0].options.dictionaries = [DictionaryController.createDefaultDictionarySettings('Old', true, '')];
        initial.profiles[0].options.general.sortFrequencyDictionary = 'Old';
        const stale = await settingsController.getOptionsFull();
        installed.push('Fresh');
        await settingsController.modifyGlobalSettings([
            {action: 'ensureDictionary', profileId: 'profile-a', item: {...DictionaryController.createDefaultDictionarySettings('Fresh', true, ''), alias: 'Keep my preferences'}},
            {action: 'setDictionarySelector', profileId: 'profile-a', selector: 'mainDictionary', expectedValue: 'Old', value: 'Fresh'},
            {action: 'setDictionarySelector', profileId: 'profile-a', selector: 'sortFrequencyDictionary', expectedValue: 'Old', value: 'Fresh'},
        ]);
        vi.spyOn(settingsController, 'getOptionsFull').mockResolvedValue(stale);
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        await expect(importer._clearDictionarySettings()).resolves.toEqual([]);
        const current = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0].options;
        expect(current.dictionaries).toEqual([{...DictionaryController.createDefaultDictionarySettings('Fresh', true, ''), alias: 'Keep my preferences'}]);
        expect(current.general.mainDictionary).toBe('Fresh');
        expect(current.general.sortFrequencyDictionary).toBe('Fresh');
    });

    test('purge cleanup cannot wipe a replacement profile occupying an obsolete index', async () => {
        const {backend, settingsController, installed} = await createHarness();
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        initial.profiles[0].options.dictionaries = [DictionaryController.createDefaultDictionarySettings('Old', true, '')];
        const stale = await settingsController.getOptionsFull();
        const replacement = {...structuredClone(initial.profiles[0]), id: 'new-profile'};
        replacement.options.dictionaries = [DictionaryController.createDefaultDictionarySettings('Fresh', true, '')];
        replacement.options.general.mainDictionary = 'Fresh';
        installed.push('Fresh');
        initial.profiles[0] = replacement;
        vi.spyOn(settingsController, 'getOptionsFull').mockResolvedValue(stale);
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        const errors = await importer._clearDictionarySettings();
        expect(errors.map(({message}) => message).join('; ')).toContain('Profile identity changed');
        const current = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0];
        expect(current).toEqual(replacement);
    });

    test('purge cleanup removes uninstalled aliases and selector-only references in every profile', async () => {
        const {backend, settingsController} = await createHarness();
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        initial.profiles[0].options.dictionaries = [
            DictionaryController.createDefaultDictionarySettings('Old', true, ''),
            {...DictionaryController.createDefaultDictionarySettings('Old', false, ''), alias: 'Second alias'},
        ];
        initial.profiles[1].options.general.sortFrequencyDictionary = 'Selector only';
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        await expect(importer._clearDictionarySettings()).resolves.toEqual([]);
        const current = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        expect(current.profiles.map(({options}) => options.dictionaries)).toEqual([[], []]);
        expect(current.profiles.map(({options}) => options.general.mainDictionary)).toEqual(['', '']);
        expect(current.profiles.map(({options}) => options.general.sortFrequencyDictionary)).toEqual([null, null]);
    });

    test('purge cleanup fails closed when the current installed generation cannot be read', async () => {
        const {backend, settingsController, dictionaryDatabase} = await createHarness();
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        initial.profiles[0].options.dictionaries = [DictionaryController.createDefaultDictionarySettings('Old', true, '')];
        const before = structuredClone(initial);
        dictionaryDatabase.getDictionaryInfo.mockRejectedValue(new Error('Current dictionary state unavailable'));
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        await expect(importer._clearDictionarySettings()).rejects.toThrow('Current dictionary state unavailable');
        expect(Reflect.get(backend, '_options')).toEqual(before);
    });


    test.each(['failed', 'stale'])('a %s replacement preference migration cannot clean away old preferences', async (outcome) => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Fresh title');
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        const previousSettings = {...DictionaryController.createDefaultDictionarySettings('Old title', true, ''), alias: 'My custom alias', definitionsCollapsible: /** @type {const} */ ('expanded')};
        initial.profiles[0].options.dictionaries = [previousSettings];
        initial.profiles[0].options.general.mainDictionary = 'Old title';
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        Reflect.set(importer, '_activeImportRunGeneration', 1);
        Reflect.set(importer, '_addDictionarySettings', vi.fn(async () => {
            if (outcome === 'stale') {
                Reflect.set(importer, '_activeImportRunGeneration', 2);
                return [];
            }
            return [new Error('Preference migration rejected')];
        }));
        Reflect.set(importer, '_verifyImportedDictionaryVisible', vi.fn(async () => {}));
        Reflect.set(importer, '_recordImportDebugSnapshot', vi.fn());
        const cleanup = vi.spyOn(importer, '_removeDictionarySettingsByName');
        const application = Reflect.get(settingsController, '_application');
        Reflect.set(application.api, 'triggerDatabaseUpdated', vi.fn(async () => {}));
        Reflect.set(settingsController, 'refresh', vi.fn(async () => {}));
        /** @type {{errors: Error[], importedTitle: string|null}} */
        const result = await Reflect.get(importer, '_finalizeImportedDictionaryResult').call(importer, {
            dictionaryTitle: 'Fresh title.zip',
            importStartTime: performance.now(),
            importDetails: {replacementDictionaryTitle: 'Old title'},
            importResult: {result: {...importSummary('Fresh title'), sourceTitle: 'Fresh title'}, errors: []},
            workerImportStartTime: performance.now(),
            workerImportEndTime: performance.now(),
            useImportSession: false,
            finalizeImportSession: false,
            importRunGeneration: 1,
            profilesDictionarySettings: {'profile-a': [{...previousSettings, index: 0}]},
            localPhaseTimings: [],
            showErrors: false,
        });
        expect(result.errors.map(({message}) => message).join('; ')).toContain(outcome === 'stale' ? 'Ignored stale import completion' : 'Preference migration rejected');
        expect(cleanup).not.toHaveBeenCalled();
        const current = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0].options;
        expect(current.dictionaries).toEqual([previousSettings]);
        expect(current.general.mainDictionary).toBe('Old title');
    });

    test.each(['selector-only', 'late-alias', 'source-reinstalled', 'newer-generation', 'stale-read-fallback'])('worker cutover migrates only preferences belonging to its live receipt (%s)', async (state) => {
        const {backend, settingsController, dictionaryDatabase} = await createHarness();
        const initial = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        const original = {...DictionaryController.createDefaultDictionarySettings('Old title', true, ''), alias: 'Primary'};
        const late = {...original, alias: 'New alias', enabled: false};
        initial.profiles[0].options.dictionaries = [original];
        const sibling = initial.profiles[1].options;
        if (state === 'late-alias') { sibling.dictionaries = [late]; }
        sibling.general.mainDictionary = 'Old title';
        sibling.general.sortFrequencyDictionary = 'Old title';
        sibling.general.popupBlurByFrequencyDictionary = 'Old title';
        sibling.anki = /** @type {import('settings').AnkiOptions} */ (/** @type {unknown} */ ({cardFormats: [{fields: {Glossary: {value: '{single-glossary-old-title}'}}}]}));
        const workerResult = {...importSummary('Fresh title'), sourceTitle: 'Fresh title', storageGenerationId: 'generation', updateSessionToken: 'token', importSuccess: true};
        const receipt = {...workerResult, replacedDictionaryTitle: 'Old title'};
        const current = state === 'selector-only' || state === 'late-alias';
        if (current) {
            dictionaryDatabase.getDictionaryInfo.mockResolvedValue([receipt]);
        } else if (state === 'source-reinstalled') {
            dictionaryDatabase.getDictionaryInfo.mockResolvedValue([receipt, importSummary('Old title')]);
        } else {
            dictionaryDatabase.getDictionaryInfo.mockResolvedValue([{...receipt, storageGenerationId: 'different-generation'}]);
        }
        if (state === 'stale-read-fallback') {
            vi.spyOn(settingsController, 'getOptionsFull').mockRejectedValue(new Error('temporary options read failure'));
        }
        const importer = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
        Reflect.set(importer, '_settingsController', settingsController);
        Reflect.set(importer, '_activeImportRunGeneration', 1);
        Reflect.set(importer, '_recordImportDebugSnapshot', vi.fn());
        Reflect.set(settingsController, 'refresh', vi.fn(async () => {}));
        const result = await importer._finalizeImportedDictionaryResult({
            dictionaryTitle: 'Old title',
            importStartTime: 1,
            importDetails: {replacementDictionaryTitle: 'Old title', updateSessionToken: 'token'},
            importResult: {result: workerResult, errors: []},
            workerImportStartTime: 1,
            workerImportEndTime: 2,
            useImportSession: false,
            finalizeImportSession: true,
            importRunGeneration: 1,
            profilesDictionarySettings: {'profile-a': [{...original, index: 0}]},
            localPhaseTimings: [],
            notifyDatabaseUpdated: false,
            showErrors: false,
        });
        expect(result.errors).toEqual([]);
        const saved = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        if (!current) {
            expect(saved).toEqual(initial);
            return;
        }
        expect(saved.profiles[0].options.dictionaries).toEqual([{...original, name: 'Fresh title'}]);
        const migrated = saved.profiles[1].options;
        expect(migrated.dictionaries).toEqual([state === 'late-alias' ? {...late, name: 'Fresh title'} : DictionaryController.createDefaultDictionarySettings('Fresh title', false, '')]);
        expect(migrated.general).toMatchObject({mainDictionary: 'Fresh title', sortFrequencyDictionary: 'Fresh title', popupBlurByFrequencyDictionary: 'Fresh title'});
        expect(migrated.anki.cardFormats[0].fields.Glossary.value).toBe('{single-glossary-fresh-title}');
    });

    test('live dictionary reconciliation recovers committed update preferences before orphan pruning', async () => {
        const {backend, settingsController, installed, dictionaryDatabase} = await createHarness();
        installed.push('Fresh title');
        const options = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        const sourceRows = [
            {...DictionaryController.createDefaultDictionarySettings('Old title', false, ''), alias: 'My custom alias', definitionsCollapsible: /** @type {const} */ ('expanded')},
            {...DictionaryController.createDefaultDictionarySettings('Old title', true, ''), alias: 'Second alias'},
        ];
        options.profiles[0].options.dictionaries = structuredClone(sourceRows);
        options.profiles[0].options.general.mainDictionary = 'Old title';
        options.profiles[0].options.general.sortFrequencyDictionary = 'Old title';
        options.profiles[0].options.anki = /** @type {import('settings').AnkiOptions} */ (/** @type {unknown} */ ({cardFormats: [{fields: {Glossary: {value: '{single-glossary-old-title} literal Old title'}}}]}));
        options.profiles[0].options.general.popupBlurByFrequencyDictionary = 'Old title';
        const replacement = {...importSummary('Fresh title'),
            sourceTitle: 'Fresh title',
            replacedDictionaryTitle: 'Old title',
            importSuccess: true,
            updateSessionToken: 'committed-token',
            storageGenerationId: 'committed-generation',
            styles: 'new styles'};
        dictionaryDatabase.getDictionaryInfo.mockResolvedValue([replacement]);
        await DictionaryController.ensureDictionarySettings(settingsController, [replacement], void 0, true, false);
        const current = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0].options;
        expect(current.dictionaries).toEqual(sourceRows.map((row) => ({...row, name: 'Fresh title', styles: 'new styles'})));
        expect(current.general.mainDictionary).toBe('Fresh title');
        expect(current.general.sortFrequencyDictionary).toBe('Fresh title');
        expect(current.general.popupBlurByFrequencyDictionary).toBe('Fresh title');
        expect(current.anki.cardFormats[0].fields.Glossary.value).toBe('{single-glossary-fresh-title} literal Old title');
        await DictionaryController.ensureDictionarySettings(settingsController, [replacement], void 0, true, false);
        expect(/** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0].options.dictionaries).toEqual(current.dictionaries);
    });

    test('live recovery preserves newer target settings when migration was partially applied', async () => {
        const {backend, settingsController, installed, dictionaryDatabase} = await createHarness();
        installed.push('Fresh title');
        const options = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        const newer = {...DictionaryController.createDefaultDictionarySettings('Fresh title', true, 'user styles'), alias: 'Shared alias'};
        options.profiles[0].options.dictionaries = [
            {...DictionaryController.createDefaultDictionarySettings('Old title', false, ''), alias: 'Shared alias'},
            newer,
        ];
        const replacement = {...importSummary('Fresh title'),
            sourceTitle: 'Fresh title',
            replacedDictionaryTitle: 'Old title',
            importSuccess: true,
            updateSessionToken: 'committed-token',
            storageGenerationId: 'committed-generation'};
        dictionaryDatabase.getDictionaryInfo.mockResolvedValue([replacement]);
        await DictionaryController.ensureDictionarySettings(settingsController, [replacement], void 0, true, false);
        expect(/** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0].options.dictionaries).toEqual([newer]);
    });

    test('ambiguous committed replacements preserve live source preferences and selectors', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Fresh title', 'Another title');
        const options = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        const old = {...DictionaryController.createDefaultDictionarySettings('Old title', false, ''), alias: 'Unresolved preference'};
        options.profiles[0].options.dictionaries = [old];
        options.profiles[0].options.general.mainDictionary = 'Old title';
        const replacements = installed.map((title) => ({...importSummary(title),
            sourceTitle: title,
            replacedDictionaryTitle: 'Old title',
            importSuccess: true,
            updateSessionToken: 'committed-token',
            storageGenerationId: title + '-generation'}));
        await DictionaryController.ensureDictionarySettings(settingsController, replacements, void 0, true, false);
        const current = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0].options;
        expect(current.dictionaries).toContainEqual(old);
        expect(current.general.mainDictionary).toBe('Old title');
    });

    test('backup reconciliation keeps recoverable source preferences without making live mutations or inserting a competing default', async () => {
        const {backend, settingsController, installed} = await createHarness();
        installed.push('Fresh title');
        const options = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        const old = {...DictionaryController.createDefaultDictionarySettings('Old title', true, ''), alias: 'Preserve from backup'};
        options.profiles[0].options.dictionaries = [old];
        const snapshot = structuredClone(options);
        const modify = vi.spyOn(settingsController, 'modifyGlobalSettings');
        const replacement = {...importSummary('Fresh title'),
            sourceTitle: 'Fresh title',
            replacedDictionaryTitle: 'Old title',
            importSuccess: true,
            updateSessionToken: 'committed-token',
            storageGenerationId: 'committed-generation'};
        await DictionaryController.ensureDictionarySettings(settingsController, [replacement], snapshot, false, false);
        expect(snapshot.profiles[0].options.dictionaries).toEqual([old]);
        expect(modify).not.toHaveBeenCalled();
        expect(options.profiles[0].options.dictionaries).toEqual([old]);
    });

    test.each(['source-reinstalled', 'target-deleted', 'target-reimported', 'target-replaced'])('a stale live replacement receipt cannot migrate preferences after %s', async (change) => {
        const {backend, settingsController, installed, dictionaryDatabase} = await createHarness();
        installed.push('Fresh title');
        const options = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options'));
        const old = {...DictionaryController.createDefaultDictionarySettings('Old title', false, ''), alias: 'Preserve the live identity'};
        options.profiles[0].options.dictionaries = [old];
        options.profiles[0].options.general.mainDictionary = 'Old title';
        options.profiles[0].options.general.popupBlurByFrequencyDictionary = 'Old title';
        const replacement = {...importSummary('Fresh title'),
            sourceTitle: 'Fresh title',
            replacedDictionaryTitle: 'Old title',
            importSuccess: true,
            updateSessionToken: 'committed-token',
            storageGenerationId: 'committed-generation'};
        switch (change) {
            case 'source-reinstalled':
                installed.push('Old title');
                dictionaryDatabase.getDictionaryInfo.mockResolvedValue([replacement, importSummary('Old title')]);
                break;
            case 'target-deleted':
                installed.splice(0);
                break;
            case 'target-replaced':
                dictionaryDatabase.getDictionaryInfo.mockResolvedValue([{...replacement, storageGenerationId: 'newer-generation', updateSessionToken: 'newer-token'}]);
                break;
            default:
                dictionaryDatabase.getDictionaryInfo.mockResolvedValue([importSummary('Fresh title')]);
                break;
        }
        await DictionaryController.ensureDictionarySettings(settingsController, [replacement], void 0, true, false);
        const current = /** @type {import('settings').Options} */ (Reflect.get(backend, '_options')).profiles[0].options;
        expect(current.dictionaries).toContainEqual(old);
        expect(current.general.mainDictionary).toBe('Old title');
        expect(current.general.popupBlurByFrequencyDictionary).toBe('Old title');
    });
});
