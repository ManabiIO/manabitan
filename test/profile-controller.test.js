/*
 * Copyright (C) 2026  Yomitan Authors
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
import {JSDOM} from 'jsdom';
import {ProfileConditionsUI} from '../ext/js/pages/settings/profile-conditions-ui.js';
import {ProfileController} from '../ext/js/pages/settings/profile-controller.js';

/**
 * @returns {ProfileController}
 */
function createControllerForInternalTests() {
    const controller = /** @type {ProfileController} */ (Object.create(ProfileController.prototype));
    Reflect.set(controller, '_profileConditionsProfileName', null);
    Reflect.set(controller, '_defaultProfileWriteGeneration', 0);
    return controller;
}

/**
 * @template T
 * @returns {{promise: Promise<T>, resolve: (value: T) => void}}
 */
function deferred() {
    /** @type {(value: T) => void} */
    let resolve = () => {};
    /** @type {Promise<T>} */
    const promise = new Promise((resolve2) => { resolve = resolve2; });
    return {promise, resolve};
}

/** @returns {Promise<void>} */
async function flush() {
    for (let i = 0; i < 20; ++i) { await Promise.resolve(); }
}

describe('ProfileController profile conditions modal', () => {
    test('openProfileConditionsModal only shows the modal after prepare succeeds', async () => {
        const controller = createControllerForInternalTests();
        const setVisible = vi.fn();
        const cleanup = vi.fn();
        const prepare = vi.fn().mockResolvedValue(void 0);
        const profileConditionsProfileName = {textContent: ''};
        Reflect.set(controller, '_profiles', [{id: 'profile-0', name: 'Default profile'}]);
        Reflect.set(controller, '_profileConditionsModal', {setVisible});
        Reflect.set(controller, '_profileConditionsUI', {cleanup, prepare});
        Reflect.set(controller, '_profileConditionsProfileName', profileConditionsProfileName);
        Reflect.set(controller, '_profileConditionsIndex', null);

        await controller.openProfileConditionsModal(0);

        expect(cleanup).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledWith(0, 'profile-0');
        expect(profileConditionsProfileName.textContent).toBe('Default profile');
        expect(Reflect.get(controller, '_profileConditionsIndex')).toBe(0);
        expect(setVisible).toHaveBeenCalledWith(true);
    });

    test('openProfileConditionsModal does not show the modal when prepare fails', async () => {
        const controller = createControllerForInternalTests();
        const setVisible = vi.fn();
        const cleanup = vi.fn();
        const prepare = vi.fn().mockRejectedValue(new Error('prepare failed'));
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        const profileConditionsProfileName = {textContent: 'Old profile'};
        Reflect.set(controller, '_profiles', [{id: 'profile-0', name: 'Default profile'}]);
        Reflect.set(controller, '_profileConditionsModal', {setVisible});
        Reflect.set(controller, '_profileConditionsUI', {cleanup, prepare});
        Reflect.set(controller, '_profileConditionsProfileName', profileConditionsProfileName);
        Reflect.set(controller, '_profileConditionsIndex', 7);

        await expect(controller.openProfileConditionsModal(0)).resolves.toBeUndefined();

        expect(cleanup).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledWith(0, 'profile-0');
        expect(profileConditionsProfileName.textContent).toBe('Old profile');
        expect(Reflect.get(controller, '_profileConditionsIndex')).toBe(7);
        expect(setVisible).not.toHaveBeenCalled();
        expect(consoleError).toHaveBeenCalledOnce();
        consoleError.mockRestore();
    });

    test('onOptionsChanged prepares the currently tracked conditions profile', async () => {
        const controller = createControllerForInternalTests();
        const cleanup = vi.fn();
        const prepare = vi.fn().mockResolvedValue(void 0);
        Reflect.set(controller, '_settingsController', {
            getOptionsFull: vi.fn().mockResolvedValue({
                profiles: [
                    {id: 'profile-0', name: 'First'},
                    {id: 'profile-1', name: 'Second'},
                ],
                profileCurrent: 1,
            }),
            profileIndex: 1,
        });
        Reflect.set(controller, '_profileConditionsUI', {cleanup, prepare});
        Reflect.set(controller, '_profileConditionsIndex', 0);
        Reflect.set(controller, '_profileConditionsProfileId', 'profile-0');
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_profileEntriesSupported', false);
        Reflect.set(controller, '_profileActiveSelect', {value: ''});
        Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());
        Reflect.set(controller, 'setDefaultProfile', vi.fn());
        Reflect.set(controller, '_getProfile', vi.fn((index) => ({id: `profile-${index}`, name: index === 0 ? 'First' : 'Second'})));

        const onOptionsChanged = /** @type {(this: ProfileController) => Promise<void>} */ (
            Reflect.get(ProfileController.prototype, '_onOptionsChanged')
        );

        await onOptionsChanged.call(controller);

        expect(cleanup).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledWith(0, 'profile-0');
        expect(Reflect.get(controller, '_updateProfileSelectOptions')).toHaveBeenCalledOnce();
        expect(Reflect.get(controller, 'setDefaultProfile')).not.toHaveBeenCalled();
        expect(Reflect.get(controller, '_profileActiveSelect').value).toBe('1');
    });
});


describe('ProfileController name save ownership', () => {
    /**
     * @returns {{controller: ProfileController, profiles: Array<{id: string, name: string}>, setGlobalSetting: ReturnType<typeof vi.fn>, refresh: ReturnType<typeof vi.fn>}}
     */
    function makeController() {
        const controller = createControllerForInternalTests();
        const profiles = [{id: 'first', name: 'Original'}, {id: 'second', name: 'Other'}];
        const setGlobalSetting = vi.fn().mockResolvedValue([{result: null}]);
        const modifyGlobalSettings = vi.fn().mockResolvedValue([{result: null}]);
        const refresh = vi.fn().mockResolvedValue(void 0);
        Reflect.set(controller, '_profiles', profiles);
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_updateSelectName', vi.fn());
        Reflect.set(controller, '_settingsController', {setGlobalSetting, modifyGlobalSettings, refresh});
        Reflect.set(controller, '_onOptionsChanged', async () => await refresh());
        return {controller, profiles, setGlobalSetting: modifyGlobalSettings, refresh};
    }

    test('coalesces rapid typing into the latest not-yet-started save', async () => {
        const {controller, profiles, setGlobalSetting} = makeController();
        const first = controller.setProfileName(0, 'Read');
        const second = controller.setProfileName(0, 'Reading');

        await Promise.all([first, second]);

        expect(setGlobalSetting).toHaveBeenCalledOnce();
        expect(setGlobalSetting).toHaveBeenCalledWith([{action: 'setProfileName', profileId: 'first', value: 'Reading'}]);
        expect(profiles[0].name).toBe('Reading');
    });

    test('serializes in-flight saves and follows the profile after reordering', async () => {
        const {controller, profiles, setGlobalSetting} = makeController();
        /** @type {ReturnType<typeof deferred<import('settings-controller').ModifyResult[]>>} */
        const firstSave = deferred();
        const firstStarted = deferred();
        setGlobalSetting
            .mockImplementationOnce(() => {
                firstStarted.resolve(void 0);
                return firstSave.promise;
            })
            .mockResolvedValueOnce([{result: null}]);

        const first = controller.setProfileName(0, 'Read');
        await firstStarted.promise;
        const second = controller.setProfileName(0, 'Reading');
        Reflect.set(controller, '_profiles', [profiles[1], profiles[0]]);
        expect(setGlobalSetting).toHaveBeenCalledOnce();
        firstSave.resolve([{result: null}]);
        await Promise.all([first, second]);

        expect(setGlobalSetting.mock.calls).toStrictEqual([
            [[{action: 'setProfileName', profileId: 'first', value: 'Read'}]],
            [[{action: 'setProfileName', profileId: 'first', value: 'Reading'}]],
        ]);
        expect(profiles[0].name).toBe('Reading');
    });

    test('reconciles latest rejected saves from persisted settings', async () => {
        const {controller, setGlobalSetting, refresh} = makeController();
        setGlobalSetting.mockResolvedValue([{error: {
            name: 'Error', message: 'name was rejected', stack: '',
        }}]);
        refresh.mockImplementation(async () => {
            Reflect.set(controller, '_profiles', [{id: 'first', name: 'Original'}, {id: 'second', name: 'Other'}]);
        });

        await expect(controller.setProfileName(0, 'Unpersisted')).rejects.toThrow('name was rejected');

        expect(refresh).toHaveBeenCalledOnce();
        expect(Reflect.get(controller, '_profiles')[0].name).toBe('Original');
    });

    test('typing during failed-save recovery survives refreshed profile objects', async () => {
        const {controller, setGlobalSetting, refresh} = makeController();
        const refreshStarted = deferred();
        const finishRefresh = deferred();
        setGlobalSetting
            .mockResolvedValueOnce([{error: {name: 'Error', message: 'rejected', stack: ''}}])
            .mockResolvedValueOnce([{result: null}]);
        refresh.mockImplementation(async () => {
            refreshStarted.resolve(void 0);
            await finishRefresh.promise;
            Reflect.set(controller, '_profiles', [{id: 'second', name: 'Other'}, {id: 'first', name: 'Original'}]);
        });
        const first = controller.setProfileName(0, 'Failed');
        const rejected = expect(first).rejects.toThrow('rejected');
        await refreshStarted.promise;
        const latest = controller.setProfileName(0, 'Latest');
        await flush();
        expect(setGlobalSetting).toHaveBeenCalledTimes(1);
        finishRefresh.resolve(void 0);
        await rejected;
        await latest;
        expect(setGlobalSetting.mock.calls[1]).toStrictEqual([[{action: 'setProfileName', profileId: 'first', value: 'Latest'}]]);
        expect(Reflect.get(controller, '_profiles')[1].name).toBe('Latest');
        expect(Reflect.get(controller, '_updateSelectName')).toHaveBeenLastCalledWith(1, 'Latest');
    });

    test('another profile edit waits for full-settings recovery', async () => {
        const {controller, setGlobalSetting, refresh} = makeController();
        const refreshStarted = deferred();
        const finishRefresh = deferred();
        setGlobalSetting
            .mockResolvedValueOnce([{error: {name: 'Error', message: 'rejected', stack: ''}}])
            .mockResolvedValueOnce([{result: null}]);
        refresh.mockImplementation(async () => {
            refreshStarted.resolve(void 0);
            await finishRefresh.promise;
            Reflect.set(controller, '_profiles', [{id: 'second', name: 'Other'}, {id: 'first', name: 'Original'}]);
        });
        const first = controller.setProfileName(0, 'Failed');
        const rejected = expect(first).rejects.toThrow('rejected');
        await refreshStarted.promise;
        const latest = controller.setProfileName(1, 'Latest');
        await flush();
        expect(setGlobalSetting).toHaveBeenCalledTimes(1);
        finishRefresh.resolve(void 0);
        await rejected;
        await latest;
        expect(setGlobalSetting.mock.calls[1]).toStrictEqual([[{action: 'setProfileName', profileId: 'second', value: 'Latest'}]]);
        expect(Reflect.get(controller, '_profiles')[0].name).toBe('Latest');
        expect(Reflect.get(controller, '_updateSelectName')).toHaveBeenLastCalledWith(0, 'Latest');
    });

    test('an older failed save does not restore the UI over a newer edit', async () => {
        const {controller, profiles, setGlobalSetting, refresh} = makeController();
        /** @type {ReturnType<typeof deferred<import('settings-controller').ModifyResult[]>>} */
        const firstSave = deferred();
        const started = deferred();
        setGlobalSetting
            .mockImplementationOnce(() => {
                started.resolve(void 0);
                return firstSave.promise;
            })
            .mockResolvedValueOnce([{result: null}]);
        const first = controller.setProfileName(0, 'First attempt');
        await started.promise;
        const second = controller.setProfileName(0, 'Latest');
        firstSave.resolve([{error: {
            name: 'Error', message: 'earlier attempt failed', stack: '',
        }}]);

        await expect(first).rejects.toThrow('earlier attempt failed');
        await second;

        expect(refresh).not.toHaveBeenCalled();
        expect(profiles[0].name).toBe('Latest');
        expect(setGlobalSetting.mock.calls[1]).toStrictEqual([[{action: 'setProfileName', profileId: 'first', value: 'Latest'}]]);
    });
});

describe('ProfileController reset preserves identity', () => {
    test('reset keeps the original ID and name while restoring default settings', async () => {
        const controller = createControllerForInternalTests();
        const original = {
            id: 'my-stable-profile',
            name: 'Reading',
            options: {general: {enable: false}},
            conditionGroups: [{conditions: []}],
        };
        Reflect.set(controller, '_profiles', [
            {id: 'another-profile', name: 'Other'},
            original,
        ]);
        const defaults = /** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [{
                name: 'Default',
                options: {general: {enable: true}},
                conditionGroups: [],
            }],
        }));
        const modifyGlobalSettings = vi.fn().mockResolvedValue([{result: true}]);
        const refresh = vi.fn().mockResolvedValue(void 0);
        Reflect.set(controller, '_settingsController', {
            getDefaultOptions: vi.fn().mockResolvedValue(defaults),
            modifyGlobalSettings,
            refresh,
        });

        await controller.resetProfile(1);

        expect(modifyGlobalSettings).toHaveBeenCalledOnce();
        expect(modifyGlobalSettings.mock.calls[0][0][0]).toStrictEqual({
            action: 'resetProfile',
            profileId: 'my-stable-profile',
            value: {
                id: 'my-stable-profile',
                name: 'Reading',
                options: {general: {enable: true}},
                conditionGroups: [],
            },
        });
        expect(refresh).toHaveBeenCalledOnce();
    });
});

describe('ProfileController async ownership', () => {
    test('reset follows the same profile object if profiles are reordered while defaults load', async () => {
        const controller = createControllerForInternalTests();
        const first = {id: 'first', name: 'First'};
        const second = {id: 'second', name: 'Second'};
        Reflect.set(controller, '_profiles', [first, second]);
        /** @type {ReturnType<typeof deferred<import('settings').Options>>} */
        const defaults = deferred();
        const modifyGlobalSettings = vi.fn().mockResolvedValue([{result: true}]);
        const refresh = vi.fn(async () => {});
        Reflect.set(controller, '_settingsController', {
            getDefaultOptions: () => defaults.promise,
            modifyGlobalSettings,
            refresh,
        });

        const operation = controller.resetProfile(0);
        await flush();
        Reflect.set(controller, '_profiles', [second, first]);
        defaults.resolve(/** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [{name: 'Default', options: {}}],
        })));
        await operation;

        expect(modifyGlobalSettings).toHaveBeenCalledOnce();
        expect(modifyGlobalSettings.mock.calls[0][0][0].profileId).toBe('first');
        expect(modifyGlobalSettings.mock.calls[0][0][0].value.name).toBe('First');
        expect(refresh).toHaveBeenCalledOnce();
    });

    test('reset does not overwrite a replacement profile if the original profile was removed', async () => {
        const controller = createControllerForInternalTests();
        const first = {name: 'First'};
        const second = {name: 'Second'};
        Reflect.set(controller, '_profiles', [first, second]);
        /** @type {ReturnType<typeof deferred<import('settings').Options>>} */
        const defaults = deferred();
        const modifyGlobalSettings = vi.fn().mockResolvedValue([{result: true}]);
        const refresh = vi.fn(async () => {});
        Reflect.set(controller, '_settingsController', {
            getDefaultOptions: () => defaults.promise,
            modifyGlobalSettings,
            refresh,
        });

        const operation = controller.resetProfile(0);
        await flush();
        Reflect.set(controller, '_profiles', [second]);
        defaults.resolve(/** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [{name: 'Default', options: {}}],
        })));
        await operation;

        expect(modifyGlobalSettings).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
    });

    test('a slower full-options refresh cannot overwrite a newer profile snapshot', async () => {
        const controller = createControllerForInternalTests();
        /** @type {ReturnType<typeof deferred<import('settings').Options>>} */
        const older = deferred();
        /** @type {ReturnType<typeof deferred<import('settings').Options>>} */
        const newer = deferred();
        const getOptionsFull = vi.fn()
            .mockImplementationOnce(() => older.promise)
            .mockImplementationOnce(() => newer.promise);
        Reflect.set(controller, '_settingsController', {
            getOptionsFull,
            profileIndex: 1,
        });
        const cleanup = vi.fn();
        const prepare = vi.fn(async () => {});
        Reflect.set(controller, '_profileConditionsUI', {cleanup, prepare});
        Reflect.set(controller, '_profileConditionsIndex', null);
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_profileEntriesSupported', false);
        Reflect.set(controller, '_profileActiveSelect', {value: ''});
        Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());
        Reflect.set(controller, 'setDefaultProfile', vi.fn());

        const onOptionsChanged = /** @type {(this: ProfileController) => Promise<void>} */ (
            Reflect.get(ProfileController.prototype, '_onOptionsChanged')
        );
        const first = onOptionsChanged.call(controller);
        const second = onOptionsChanged.call(controller);
        await flush();

        newer.resolve(/** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [{name: 'New A'}, {name: 'New B'}],
            profileCurrent: 1,
        })));
        await second;
        older.resolve(/** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [{name: 'Old A'}, {name: 'Old B'}],
            profileCurrent: 0,
        })));
        await first;

        expect(Reflect.get(controller, '_profiles').map((profile) => profile.name)).toEqual(['New A', 'New B']);
        expect(Reflect.get(controller, '_profileCurrent')).toBe(1);
        expect(Reflect.get(controller, '_profileActiveSelect').value).toBe('1');
        expect(cleanup).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledOnce();
    });
});


describe('ProfileController condition modal ownership', () => {
    test('a slower first modal open cannot overwrite a newer profile open', async () => {
        const controller = createControllerForInternalTests();
        const profiles = [{name: 'First'}, {name: 'Second'}];
        Reflect.set(controller, '_profiles', profiles);
        const first = deferred();
        const second = deferred();
        const prepare = vi.fn()
            .mockImplementationOnce(() => first.promise)
            .mockImplementationOnce(() => second.promise);
        const cleanup = vi.fn();
        const setVisible = vi.fn();
        const profileConditionsProfileName = {textContent: ''};
        Reflect.set(controller, '_profileConditionsUI', {cleanup, prepare});
        Reflect.set(controller, '_profileConditionsModal', {setVisible});
        Reflect.set(controller, '_profileConditionsProfileName', profileConditionsProfileName);
        Reflect.set(controller, '_profileConditionsIndex', null);

        const older = controller.openProfileConditionsModal(0);
        await flush();
        const newer = controller.openProfileConditionsModal(1);
        await flush();

        second.resolve(void 0);
        await newer;
        expect(profileConditionsProfileName.textContent).toBe('Second');
        expect(Reflect.get(controller, '_profileConditionsIndex')).toBe(1);
        expect(setVisible).toHaveBeenCalledTimes(1);

        first.resolve(void 0);
        await older;
        expect(profileConditionsProfileName.textContent).toBe('Second');
        expect(Reflect.get(controller, '_profileConditionsIndex')).toBe(1);
        expect(setVisible).toHaveBeenCalledTimes(1);
    });

    test('a modal open is dropped if its target profile moves while conditions load', async () => {
        const controller = createControllerForInternalTests();
        const firstProfile = {name: 'First'};
        const secondProfile = {name: 'Second'};
        Reflect.set(controller, '_profiles', [firstProfile, secondProfile]);
        const pending = deferred();
        const prepare = vi.fn(() => pending.promise);
        const setVisible = vi.fn();
        Reflect.set(controller, '_profileConditionsUI', {cleanup: vi.fn(), prepare});
        Reflect.set(controller, '_profileConditionsModal', {setVisible});
        Reflect.set(controller, '_profileConditionsProfileName', {textContent: ''});
        Reflect.set(controller, '_profileConditionsIndex', null);

        const operation = controller.openProfileConditionsModal(0);
        await flush();
        Reflect.set(controller, '_profiles', [secondProfile, firstProfile]);
        pending.resolve(void 0);
        await operation;

        expect(setVisible).not.toHaveBeenCalled();
        expect(Reflect.get(controller, '_profileConditionsIndex')).toBe(null);
    });
});

describe('ProfileController profile modal identity', () => {
    test('duplicating a profile keeps the non-first default selected', async () => {
        const controller = createControllerForInternalTests();
        const dom = new JSDOM();
        vi.stubGlobal('document', dom.window.document);
        try {
            const active = dom.window.document.createElement('select');
            Reflect.set(controller, '_profileActiveSelect', active);
            Reflect.set(controller, '_profileCopySourceSelect', dom.window.document.createElement('select'));
            Reflect.set(controller, '_profiles', [{id: 'a', name: 'First'}, {id: 'b', name: 'Second'}]);
            Reflect.set(controller, '_profileCurrent', 1);
            Reflect.set(controller, '_settingsController', {modifyGlobalSettings: vi.fn().mockResolvedValue([{result: true}])});
            controller._updateProfileSelectOptions();
            active.value = '1';

            await controller.duplicateProfile(0);

            expect(active.options).toHaveLength(3);
            expect(active.value).toBe('1');
            expect(active.selectedOptions[0].textContent).toBe('Second');
        } finally {
            vi.unstubAllGlobals();
            dom.window.close();
        }
    });

    test('reset confirmation follows the selected profile after it is reordered', () => {
        const controller = createControllerForInternalTests();
        const profiles = [
            {id: 'first', name: 'First'},
            {id: 'second', name: 'Second'},
        ];
        const modal = {node: {dataset: {}}, setVisible: vi.fn()};
        const resetProfile = vi.fn();
        Reflect.set(controller, '_profiles', profiles);
        Reflect.set(controller, '_profileResetModal', modal);
        Reflect.set(controller, '_resetProfileNameElement', {textContent: ''});
        Reflect.set(controller, 'resetProfile', resetProfile);

        controller.openResetProfileModal(0);
        Reflect.set(controller, '_profiles', [profiles[1], profiles[0]]);
        controller._onResetConfirm();

        expect(resetProfile).toHaveBeenCalledWith(1);
    });

    test('copy confirmation follows the destination and source IDs after reordering', () => {
        const controller = createControllerForInternalTests();
        const profiles = [
            {id: 'first', name: 'First'},
            {id: 'second', name: 'Second'},
        ];
        const options = profiles.map(({id}) => ({value: `id:${id}`, disabled: false}));
        const select = {
            querySelectorAll: () => options,
            value: '',
        };
        const modal = {node: {dataset: {}}, setVisible: vi.fn()};
        const copyProfile = vi.fn();
        Reflect.set(controller, '_profiles', profiles);
        Reflect.set(controller, '_profileCurrent', 0);
        Reflect.set(controller, '_profileCopySourceSelect', select);
        Reflect.set(controller, '_profileCopyModal', modal);
        Reflect.set(controller, 'copyProfile', copyProfile);

        controller.openCopyProfileModal(1);
        expect(select.value).toBe('id:first');
        Reflect.set(controller, '_profiles', [profiles[1], profiles[0]]);
        controller._onCopyConfirm();

        expect(copyProfile).toHaveBeenCalledWith(1, 0);
    });

    test('reset confirmation is a no-op if its profile was removed', () => {
        const controller = createControllerForInternalTests();
        const profile = {id: 'removed', name: 'Removed'};
        const resetProfile = vi.fn();
        Reflect.set(controller, '_profiles', [profile, {id: 'survivor', name: 'Survivor'}]);
        Reflect.set(controller, '_profileResetModal', {setVisible: vi.fn()});
        Reflect.set(controller, '_resetProfileNameElement', {textContent: ''});
        Reflect.set(controller, 'resetProfile', resetProfile);

        controller.openResetProfileModal(0);
        Reflect.set(controller, '_profiles', [{id: 'survivor', name: 'Survivor'}]);
        controller._onResetConfirm();

        expect(resetProfile).not.toHaveBeenCalled();
    });

    test('delete confirmation is a no-op if its profile was removed', () => {
        const controller = createControllerForInternalTests();
        const profile = {id: 'removed', name: 'Removed'};
        const deleteProfile = vi.fn();
        Reflect.set(controller, '_profiles', [profile, {id: 'survivor', name: 'Survivor'}]);
        Reflect.set(controller, '_profileRemoveModal', {setVisible: vi.fn()});
        Reflect.set(controller, '_removeProfileNameElement', {textContent: ''});
        Reflect.set(controller, 'deleteProfile', deleteProfile);

        controller.openDeleteProfileModal(0);
        Reflect.set(controller, '_profiles', [{id: 'survivor', name: 'Survivor'}]);
        controller._onDeleteConfirm();

        expect(deleteProfile).not.toHaveBeenCalled();
    });

    test('copy confirmation is a no-op if its destination profile was removed', () => {
        const controller = createControllerForInternalTests();
        const profiles = [{id: 'destination', name: 'Destination'}, {id: 'source', name: 'Source'}];
        const copyProfile = vi.fn();
        Reflect.set(controller, '_profiles', profiles);
        Reflect.set(controller, '_profileCurrent', 1);
        Reflect.set(controller, '_profileCopySourceSelect', {
            querySelectorAll: () => profiles.map(({id}) => ({value: `id:${id}`, disabled: false})),
            value: '',
        });
        Reflect.set(controller, '_profileCopyModal', {setVisible: vi.fn()});
        Reflect.set(controller, 'copyProfile', copyProfile);

        controller.openCopyProfileModal(0);
        Reflect.set(controller, '_profiles', [profiles[1]]);
        controller._onCopyConfirm();

        expect(copyProfile).not.toHaveBeenCalled();
    });

    test('copy confirmation resolves refreshed destination and source objects by ID', () => {
        const controller = createControllerForInternalTests();
        const profiles = [{id: 'destination', name: 'Destination'}, {id: 'source', name: 'Source'}];
        const copyProfile = vi.fn();
        const dom = new JSDOM('<select></select>');
        vi.stubGlobal('document', dom.window.document);
        const select = /** @type {HTMLSelectElement} */ (dom.window.document.querySelector('select'));
        Reflect.set(controller, '_profiles', profiles);
        Reflect.set(controller, '_profileCurrent', 1);
        Reflect.set(controller, '_profileCopySourceSelect', select);
        Reflect.set(controller, '_getAllProfileSelects', () => [select]);
        Reflect.set(controller, '_profileCopyModal', {setVisible: vi.fn()});
        Reflect.set(controller, 'copyProfile', copyProfile);

        controller._updateProfileSelectOptions();
        controller.openCopyProfileModal(0);
        Reflect.set(controller, '_profiles', profiles.map((profile) => ({...profile})));
        controller._onCopyConfirm();

        expect(copyProfile).toHaveBeenCalledWith(1, 0);
        vi.unstubAllGlobals();
    });

    test('copy source removal is a no-op after the source options are rebuilt', () => {
        const controller = createControllerForInternalTests();
        const destination = {id: 'destination', name: 'Destination'};
        const source = {id: 'source', name: 'Source'};
        const copyProfile = vi.fn();
        const dom = new JSDOM('<select></select>');
        vi.stubGlobal('document', dom.window.document);
        const select = /** @type {HTMLSelectElement} */ (dom.window.document.querySelector('select'));
        Reflect.set(controller, '_profiles', [destination, source]);
        Reflect.set(controller, '_profileCurrent', 1);
        Reflect.set(controller, '_profileCopySourceSelect', select);
        Reflect.set(controller, '_getAllProfileSelects', () => [select]);
        Reflect.set(controller, '_profileCopyModal', {setVisible: vi.fn()});
        Reflect.set(controller, 'copyProfile', copyProfile);

        controller._updateProfileSelectOptions();
        controller.openCopyProfileModal(0);
        Reflect.set(controller, '_profiles', [{...destination}]);
        controller._updateProfileSelectOptions();
        controller._onCopyConfirm();

        expect(copyProfile).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
    });

    test('copy source selection, renamed label and disabled destination survive a reorder', () => {
        const controller = createControllerForInternalTests();
        const destination = {id: 'destination', name: 'Destination'};
        const source = {id: 'source', name: 'Source'};
        const dom = new JSDOM('<select></select>');
        vi.stubGlobal('document', dom.window.document);
        const select = /** @type {HTMLSelectElement} */ (dom.window.document.querySelector('select'));
        Reflect.set(controller, '_profiles', [destination, source]);
        Reflect.set(controller, '_profileCurrent', 1);
        Reflect.set(controller, '_profileCopySourceSelect', select);
        Reflect.set(controller, '_profileCopyModal', {setVisible: vi.fn()});
        Reflect.set(controller, '_getAllProfileSelects', () => [select]);

        controller._updateProfileSelectOptions();
        controller.openCopyProfileModal(0);
        expect(select.value).toBe('id:source');

        const renamedProfiles = [{...source, name: 'Renamed source'}, {...destination}];
        Reflect.set(controller, '_profiles', renamedProfiles);
        controller._updateProfileSelectOptions();

        expect(select.value).toBe('id:source');
        expect(select.options[0].textContent).toBe('Renamed source');
        expect(select.options[0].disabled).toBe(false);
        expect(select.options[1].disabled).toBe(true);
        const copyProfile = vi.fn();
        Reflect.set(controller, 'copyProfile', copyProfile);
        select.value = 'id:destination';
        controller._onCopyConfirm();
        expect(copyProfile).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
    });

    test('a single profile can be reset from its confirmation modal', async () => {
        const controller = createControllerForInternalTests();
        const profile = {
            id: 'only-profile',
            name: 'Only profile',
            options: {general: {enable: false}},
            conditionGroups: [{conditions: []}],
        };
        const defaults = /** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [{name: 'Default', options: {general: {enable: true}}, conditionGroups: []}],
        }));
        const modifyGlobalSettings = vi.fn().mockResolvedValue([{result: true}]);
        const refresh = vi.fn().mockResolvedValue(void 0);
        const modal = {setVisible: vi.fn()};
        Reflect.set(controller, '_profiles', [profile]);
        Reflect.set(controller, '_profileResetModal', modal);
        Reflect.set(controller, '_resetProfileNameElement', {textContent: ''});
        Reflect.set(controller, '_settingsController', {
            getDefaultOptions: vi.fn().mockResolvedValue(defaults),
            modifyGlobalSettings,
            refresh,
        });

        controller.openResetProfileModal(0);
        expect(modal.setVisible).toHaveBeenCalledWith(true);
        expect(Reflect.get(controller, '_resetProfileNameElement').textContent).toBe('Only profile');

        controller._onResetConfirm();
        await flush();

        expect(modifyGlobalSettings).toHaveBeenCalledWith([{
            action: 'resetProfile',
            profileId: 'only-profile',
            value: {
                id: 'only-profile',
                name: 'Only profile',
                options: {general: {enable: true}},
                conditionGroups: [],
            },
        }]);
        expect(refresh).toHaveBeenCalledOnce();
    });
});

describe('ProfileConditionsUI prepare ownership', () => {
    test('only the latest overlapping profile preparation can populate the shared UI', async () => {
        const ui = /** @type {ProfileConditionsUI} */ (Object.create(ProfileConditionsUI.prototype));
        /** @type {ReturnType<typeof deferred<import('settings').Options>>} */
        const first = deferred();
        /** @type {ReturnType<typeof deferred<import('settings').Options>>} */
        const second = deferred();
        const getOptionsFull = vi.fn()
            .mockImplementationOnce(() => first.promise)
            .mockImplementationOnce(() => second.promise);
        const addConditionGroup = vi.fn();
        const addEventListener = vi.fn();
        Reflect.set(ui, '_settingsController', {getOptionsFull});
        Reflect.set(ui, '_prepareToken', null);
        Reflect.set(ui, '_profileIndex', 0);
        Reflect.set(ui, '_addConditionGroup', addConditionGroup);
        Reflect.set(ui, '_eventListeners', {addEventListener});
        Reflect.set(ui, '_addConditionGroupButton', {});

        const older = ui.prepare(0, 'profile-a');
        const newer = ui.prepare(1, 'profile-b');
        await flush();

        second.resolve(/** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [
                {id: 'profile-a', conditionGroups: [{name: 'old'}]},
                {id: 'profile-b', conditionGroups: [{name: 'new'}]},
            ],
        })));
        await newer;
        first.resolve(/** @type {import('settings').Options} */ (/** @type {unknown} */ ({
            profiles: [
                {id: 'profile-a', conditionGroups: [{name: 'stale'}]},
                {id: 'profile-b', conditionGroups: []},
            ],
        })));
        await older;

        expect(addConditionGroup).toHaveBeenCalledTimes(1);
        expect(addConditionGroup.mock.calls[0][0]).toEqual({name: 'new'});
        expect(addConditionGroup.mock.calls[0][1]).toBe(0);
        expect(Reflect.get(ui, '_profileIndex')).toBe(1);
        expect(addEventListener).toHaveBeenCalledTimes(1);
    });
});


describe('ProfileController condition profile identity', () => {
    test('a tracked conditions profile follows its stable ID after profile reordering', async () => {
        const controller = createControllerForInternalTests();
        const prepare = vi.fn(async () => {});
        const cleanup = vi.fn();
        const setVisible = vi.fn();
        const profileName = {textContent: 'First'};
        Reflect.set(controller, '_settingsController', {
            getOptionsFull: vi.fn().mockResolvedValue({
                profiles: [
                    {id: 'profile-b', name: 'Second'},
                    {id: 'profile-a', name: 'First'},
                ],
                profileCurrent: 0,
            }),
            profileIndex: 0,
        });
        Reflect.set(controller, '_profileConditionsUI', {cleanup, prepare});
        Reflect.set(controller, '_profileConditionsIndex', 0);
        Reflect.set(controller, '_profileConditionsProfileId', 'profile-a');
        Reflect.set(controller, '_profileConditionsOpenToken', null);
        Reflect.set(controller, '_profileConditionsModal', {setVisible});
        Reflect.set(controller, '_profileConditionsProfileName', profileName);
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_profileEntriesSupported', false);
        Reflect.set(controller, '_profileActiveSelect', {value: ''});
        Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());
        Reflect.set(controller, 'setDefaultProfile', vi.fn());

        await controller._onOptionsChanged();

        expect(Reflect.get(controller, '_profileConditionsIndex')).toBe(1);
        expect(Reflect.get(controller, '_profileConditionsProfileId')).toBe('profile-a');
        expect(profileName.textContent).toBe('First');
        expect(prepare).toHaveBeenCalledWith(1, 'profile-a');
        expect(setVisible).not.toHaveBeenCalled();
    });

    test('deleting the tracked conditions profile closes rather than retargeting the modal', async () => {
        const controller = createControllerForInternalTests();
        const prepare = vi.fn(async () => {});
        const cleanup = vi.fn();
        const setVisible = vi.fn();
        Reflect.set(controller, '_settingsController', {
            getOptionsFull: vi.fn().mockResolvedValue({
                profiles: [
                    {id: 'profile-b', name: 'Second'},
                ],
                profileCurrent: 0,
            }),
            profileIndex: 0,
        });
        Reflect.set(controller, '_profileConditionsUI', {cleanup, prepare});
        Reflect.set(controller, '_profileConditionsIndex', 0);
        Reflect.set(controller, '_profileConditionsProfileId', 'profile-a');
        Reflect.set(controller, '_profileConditionsOpenToken', null);
        Reflect.set(controller, '_profileConditionsModal', {setVisible});
        Reflect.set(controller, '_profileConditionsProfileName', {textContent: 'First'});
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_profileEntriesSupported', false);
        Reflect.set(controller, '_profileActiveSelect', {value: ''});
        Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());
        Reflect.set(controller, 'setDefaultProfile', vi.fn());

        await controller._onOptionsChanged();

        expect(Reflect.get(controller, '_profileConditionsIndex')).toBe(null);
        expect(Reflect.get(controller, '_profileConditionsProfileId')).toBe(null);
        expect(setVisible).toHaveBeenCalledWith(false);
        expect(prepare).not.toHaveBeenCalled();
    });
});

describe('ProfileController displayed profile ownership', () => {
    test.each([
        {name: 'preserves a valid non-default settings selection', viewed: 1, expected: 1},
        {name: 'repairs an invalid viewed index after profile deletion', viewed: 7, expected: 0},
    ])('$name', async ({viewed, expected}) => {
        const controller = createControllerForInternalTests();
        const settingsController = {
            profileIndex: viewed,
            getOptionsContext: () => ({index: viewed, profileId: `profile-${viewed}`}),
            setProfileSelection(/** @type {number} */ index, /** @type {string|null} */ profileId) { this.profileIndex = index; Reflect.set(this, '_viewedProfileId', profileId); },
            getOptionsFull: vi.fn().mockResolvedValue({
                profiles: [
                    {id: 'profile-a', name: 'Default'},
                    {id: 'profile-b', name: 'Editing'},
                ],
                profileCurrent: 0,
            }),
        };
        const cleanup = vi.fn();
        const prepare = vi.fn().mockResolvedValue(void 0);
        const select = {value: ''};
        const setDefaultProfile = vi.fn();
        Reflect.set(controller, '_settingsController', settingsController);
        Reflect.set(controller, '_profileConditionsUI', {cleanup, prepare});
        Reflect.set(controller, '_profileConditionsIndex', null);
        Reflect.set(controller, '_profileConditionsProfileId', null);
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_profileEntriesSupported', false);
        Reflect.set(controller, '_profileActiveSelect', select);
        Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());
        Reflect.set(controller, 'setDefaultProfile', setDefaultProfile);

        await controller._onOptionsChanged();

        expect(settingsController.profileIndex).toBe(expected);
        expect(Reflect.get(controller, '_profileCurrent')).toBe(0);
        expect(select.value).toBe('0');
        expect(setDefaultProfile).not.toHaveBeenCalled();
        expect(cleanup).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledWith(expected, `profile-${expected === 0 ? 'a' : 'b'}`);
    });
});

test('condition group count events resolve the displayed entry by profile ID', () => {
    const controller = /** @type {ProfileController} */ (Object.create(ProfileController.prototype));
    const first = {setConditionGroupsCount: vi.fn()};
    const second = {setConditionGroupsCount: vi.fn()};
    Reflect.set(controller, '_profiles', [{id: 'profile-b'}, {id: 'profile-a'}]);
    Reflect.set(controller, '_profileEntryList', [first, second]);

    const handler = /** @type {(this: ProfileController, event: {count: number, profileIndex: number, profileId: string}) => void} */ (
        Reflect.get(ProfileController.prototype, '_onConditionGroupCountChanged')
    );
    handler.call(controller, {count: 4, profileIndex: 0, profileId: 'profile-a'});

    expect(first.setConditionGroupsCount).not.toHaveBeenCalled();
    expect(second.setConditionGroupsCount).toHaveBeenCalledWith(4);
});

describe('ProfileController default profile write failures', () => {
    /**
     * @param {ProfileController} controller
     * @param {any} settingsController
     * @param {any} activeSelect
     */
    function configure(controller, settingsController, activeSelect) {
        Reflect.set(controller, '_settingsController', settingsController);
        Reflect.set(controller, '_profiles', [{id: 'a', name: 'First'}, {id: 'b', name: 'Second'}, {id: 'c', name: 'Third'}]);
        settingsController._viewedProfileId ??= Reflect.get(controller, '_profiles')[settingsController.profileIndex]?.id ?? null;
        settingsController.getOptionsContext ??= () => ({index: settingsController.profileIndex, profileId: settingsController._viewedProfileId});
        settingsController.setProfileSelection ??= (/** @type {number} */ index, /** @type {string|null} */ profileId) => {
            settingsController.profileIndex = index;
            Reflect.set(settingsController, '_viewedProfileId', profileId);
        };
        Reflect.set(controller, '_profileCurrent', 0);
        Reflect.set(controller, '_profileActiveSelect', activeSelect);
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_profileEntriesSupported', false);
        Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());
        Reflect.set(controller, '_profileConditionsUI', {cleanup: vi.fn(), prepare: vi.fn().mockResolvedValue(void 0)});
        Reflect.set(controller, '_profileConditionsIndex', null);
        Reflect.set(controller, '_profileConditionsProfileId', null);
        Reflect.set(controller, '_profileConditionsOpenToken', null);
        Reflect.set(controller, '_profileConditionsModal', null);
        Reflect.set(controller, '_profileConditionsProfileName', null);
    }

    test('a stale failed write cannot overwrite the newer default while it is pending', async () => {
        const controller = createControllerForInternalTests();
        const firstWrite = deferred();
        const secondWrite = deferred();
        let persistedDefault = 0;
        const settingsController = {
            profileIndex: 0,
            modifyGlobalSettings: vi.fn()
                .mockReturnValueOnce(firstWrite.promise)
                .mockReturnValueOnce(secondWrite.promise),
            getOptionsFull: vi.fn(async () => ({profiles: [{id: 'a'}, {id: 'b'}, {id: 'c'}], profileCurrent: persistedDefault})),
        };
        const activeSelect = {value: '0'};
        configure(controller, settingsController, activeSelect);

        const first = controller.setDefaultProfile(1);
        const second = controller.setDefaultProfile(2);
        firstWrite.resolve([{error: {name: 'Error', message: 'stale write rejected', stack: ''}}]);
        await expect(first).rejects.toThrow('stale write rejected');

        expect(Reflect.get(controller, '_profileCurrent')).toBe(0);
        expect(activeSelect.value).toBe('0');
        expect(settingsController.profileIndex).toBe(0);

        persistedDefault = 2;
        secondWrite.resolve([{result: true}]);
        await second;
        expect(Reflect.get(controller, '_profileCurrent')).toBe(2);
        expect(activeSelect.value).toBe('2');
        expect(settingsController.profileIndex).toBe(2);
    });

    test('both failed writes reconcile the latest persisted default', async () => {
        const controller = createControllerForInternalTests();
        const firstWrite = deferred();
        const secondWrite = deferred();
        const settingsController = {
            profileIndex: 0,
            modifyGlobalSettings: vi.fn().mockReturnValueOnce(firstWrite.promise).mockReturnValueOnce(secondWrite.promise),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: [{id: 'a'}, {id: 'b'}, {id: 'c'}], profileCurrent: 0}),
        };
        const activeSelect = {value: '0'};
        configure(controller, settingsController, activeSelect);

        const first = controller.setDefaultProfile(1);
        const second = controller.setDefaultProfile(2);
        firstWrite.resolve([{error: {name: 'Error', message: 'first failed', stack: ''}}]);
        secondWrite.resolve([{error: {name: 'Error', message: 'second failed', stack: ''}}]);
        await expect(first).rejects.toThrow('first failed');
        await expect(second).rejects.toThrow('second failed');
        expect(Reflect.get(controller, '_profileCurrent')).toBe(0);
        expect(activeSelect.value).toBe('0');
    });
    test('a rejected default-profile write refreshes the selector from persisted settings', async () => {
        const controller = createControllerForInternalTests();
        const activeSelect = {value: '0'};
        const settingsController = {
            profileIndex: 0,
            modifyGlobalSettings: vi.fn().mockResolvedValue([{error: {name: 'Error', message: 'profile write rejected', stack: ''}}]),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: [{id: 'a', name: 'First'}, {id: 'b', name: 'Second'}], profileCurrent: 0}),
        };
        configure(controller, settingsController, activeSelect);

        await expect(controller.setDefaultProfile(1)).rejects.toThrow('profile write rejected');

        expect(Reflect.get(controller, '_profileCurrent')).toBe(0);
        expect(activeSelect.value).toBe('0');
        expect(settingsController.profileIndex).toBe(0);
    });

    test.each([
        {name: 'transport rejection', write: () => Promise.reject(new Error('transport failed')), message: 'transport failed'},
        {name: 'malformed response', write: () => Promise.resolve([]), message: 'invalid result'},
    ])('reconciles a $name while preserving its original error', async ({write, message}) => {
        const controller = createControllerForInternalTests();
        const activeSelect = {value: '0'};
        const settingsController = {
            profileIndex: 0,
            modifyGlobalSettings: vi.fn(write),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: [{id: 'a'}, {id: 'b'}], profileCurrent: 0}),
        };
        configure(controller, settingsController, activeSelect);

        await expect(controller.setDefaultProfile(1)).rejects.toThrow(message);
    });

    test('preserves the original write error when refresh fails', async () => {
        const controller = createControllerForInternalTests();
        const refreshError = new Error('refresh failed');
        const settingsController = {
            profileIndex: 0,
            modifyGlobalSettings: vi.fn().mockRejectedValue(new Error('write failed')),
            getOptionsFull: vi.fn().mockRejectedValue(refreshError),
        };
        configure(controller, settingsController, {value: '0'});

        await expect(controller.setDefaultProfile(1)).rejects.toThrow('write failed');
    });

    test('does not reset a viewed non-default profile changed while the write is pending', async () => {
        const controller = createControllerForInternalTests();
        const write = deferred();
        const settingsController = {
            profileIndex: 0,
            setProfileSelection(/** @type {number} */ index, /** @type {string|null} */ profileId) { this.profileIndex = index; Reflect.set(this, '_viewedProfileId', profileId); },
            modifyGlobalSettings: vi.fn(() => write.promise),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: [{id: 'a'}, {id: 'b'}, {id: 'c'}], profileCurrent: 0}),
        };
        configure(controller, settingsController, {value: '0'});

        const save = controller.setDefaultProfile(1);
        settingsController.setProfileSelection(2, 'c');
        write.resolve([{error: {name: 'Error', message: 'write rejected', stack: ''}}]);
        await expect(save).rejects.toThrow('write rejected');
        expect(settingsController.profileIndex).toBe(2);
    });

    test('keeps a newly viewed profile after a successful default change', async () => {
        const controller = createControllerForInternalTests();
        const write = deferred();
        const settingsController = {
            profileIndex: 0,
            setProfileSelection(/** @type {number} */ index, /** @type {string|null} */ profileId) { this.profileIndex = index; Reflect.set(this, '_viewedProfileId', profileId); },
            modifyGlobalSettings: vi.fn(() => write.promise),
            getOptionsFull: vi.fn().mockResolvedValue({profiles: [{id: 'a'}, {id: 'b'}, {id: 'c'}], profileCurrent: 1}),
        };
        configure(controller, settingsController, {value: '0'});

        const save = controller.setDefaultProfile(1);
        settingsController.setProfileSelection(2, 'c');
        write.resolve([{result: true}]);
        await save;
        expect(settingsController.profileIndex).toBe(2);
        expect(Reflect.get(controller, '_profileCurrent')).toBe(1);
    });
});

describe('ProfileController profile deletion indices', () => {
    test.each([
        {name: 'removing the active first profile with one survivor', count: 2, active: 0, viewed: 0, deleted: 0, nextActive: 0, nextViewed: 0},
        {name: 'removing the first profile while a later one is active', count: 3, active: 1, viewed: 2, deleted: 0, nextActive: 0, nextViewed: 1},
        {name: 'removing the active last profile', count: 3, active: 2, viewed: 2, deleted: 2, nextActive: 1, nextViewed: 1},
        {name: 'removing an unrelated later profile', count: 3, active: 0, viewed: 0, deleted: 2, nextActive: 0, nextViewed: 0},
        {name: 'removing a profile before the one selected in settings', count: 3, active: 0, viewed: 2, deleted: 1, nextActive: 0, nextViewed: 1},
    ])('$name', async ({count, active, viewed, deleted, nextActive, nextViewed}) => {
        const controller = createControllerForInternalTests();
        const profiles = Array.from({length: count}, (_, i) => ({id: `p${i}`, name: `Profile ${i}`}));
        /** @type {string[]} */
        const calls = [];
        const refreshProfileIndex = vi.fn(() => { calls.push('refresh'); });
        const modifyGlobalSettings = vi.fn(async (/** @type {import('settings-modifications').Modification[]} */ targets) => {
            calls.push('persist');
            return targets.map(() => ({result: true}));
        });
        const settingsController = {
            profileIndex: viewed,
            getOptionsContext: () => ({index: viewed, profileId: `p${viewed}`}),
            setProfileSelection(/** @type {number} */ index, /** @type {string|null} */ profileId) {
                this.profileIndex = index;
                Reflect.set(this, '_viewedProfileId', profileId);
                refreshProfileIndex();
            },
            refreshProfileIndex,
            modifyGlobalSettings,
        };
        Reflect.set(controller, '_profiles', profiles);
        Reflect.set(controller, '_profileCurrent', active);
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_settingsController', settingsController);
        Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());

        await controller.deleteProfile(deleted);

        expect(Reflect.get(controller, '_profileCurrent')).toBe(nextActive);
        expect(settingsController.profileIndex).toBe(nextViewed);
        expect(settingsController.profileIndex).toBeGreaterThanOrEqual(0);
        expect(Reflect.get(controller, '_profiles')).toHaveLength(count - 1);
        expect(modifyGlobalSettings).toHaveBeenCalledOnce();
        expect(calls[0]).toBe('persist');
        expect(refreshProfileIndex).toHaveBeenCalledOnce();
        expect(modifyGlobalSettings.mock.calls[0][0]).toStrictEqual([{action: 'deleteProfile', profileId: `p${deleted}`}]);
    });
});


test('ProfileController Add duplicates the selected ID while its profile-list refresh is pending', async () => {
    const controller = createControllerForInternalTests();
    const refresh = deferred();
    const settingsController = {
        profileIndex: 1,
        getOptionsContext: () => ({index: 1, profileId: 'a'}),
        getOptionsFull: () => refresh.promise,
    };
    const profiles = [{id: 'a', name: 'A'}, {id: 'b', name: 'B'}];
    const duplicateProfile = vi.fn();
    Reflect.set(controller, '_settingsController', settingsController);
    Reflect.set(controller, '_profiles', profiles);
    Reflect.set(controller, '_profileCurrent', 0);
    Reflect.set(controller, '_profileActiveSelect', {value: ''});
    Reflect.set(controller, '_profileConditionsUI', {cleanup: vi.fn(), prepare: vi.fn().mockResolvedValue(void 0)});
    Reflect.set(controller, '_profileConditionsProfileId', null);
    Reflect.set(controller, '_profileConditionsIndex', null);
    Reflect.set(controller, '_profileEntryList', []);
    Reflect.set(controller, '_profileEntriesSupported', false);
    Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());
    Reflect.set(controller, 'duplicateProfile', duplicateProfile);

    const optionsRefresh = controller._onOptionsChanged();
    controller._onAdd();
    expect(duplicateProfile).toHaveBeenCalledWith(0);
    expect(Reflect.get(controller, '_profiles')).toBe(profiles);

    refresh.resolve({
        profileCurrent: 0,
        profiles: [{id: 'b', name: 'B'}, {id: 'a', name: 'A'}],
    });
    await optionsRefresh;
});

describe('ProfileController deletion write failures', () => {
    test('a per-target rejection refreshes persisted state without advancing the settings index', async () => {
        const controller = createControllerForInternalTests();
        const refresh = vi.fn().mockResolvedValue(void 0);
        const refreshProfileIndex = vi.fn();
        const settingsController = {
            profileIndex: 1,
            getOptionsContext: () => ({index: 1, profileId: 'b'}),
            refresh,
            refreshProfileIndex,
            modifyGlobalSettings: vi.fn().mockResolvedValue([{error: {name: 'Error', message: 'delete rejected', stack: ''}}]),
        };
        Reflect.set(controller, '_profiles', [{id: 'a', name: 'First'}, {id: 'b', name: 'Second'}]);
        Reflect.set(controller, '_profileCurrent', 1);
        Reflect.set(controller, '_profileEntryList', []);
        Reflect.set(controller, '_settingsController', settingsController);
        const reconcile = vi.fn().mockResolvedValue(void 0);
        Reflect.set(controller, '_onOptionsChanged', reconcile);
        Reflect.set(controller, '_updateProfileSelectOptions', vi.fn());

        await expect(controller.deleteProfile(0)).rejects.toThrow('delete rejected');

        expect(reconcile).toHaveBeenCalledOnce();
        expect(refreshProfileIndex).not.toHaveBeenCalled();
        expect(settingsController.profileIndex).toBe(1);
    });
});
