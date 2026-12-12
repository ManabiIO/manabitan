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

import {afterEach, expect, vi} from 'vitest';
import {log} from '../ext/js/core/log.js';
import {BackupController} from '../ext/js/pages/settings/backup-controller.js';
import {DictionaryController} from '../ext/js/pages/settings/dictionary-controller.js';
import {createDomTest} from './fixtures/dom-test.js';

const test = createDomTest();

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

/**
 * @param {unknown} settings
 * @returns {BackupController}
 */
function createController(settings) {
    return new BackupController(/** @type {import('../ext/js/pages/settings/settings-controller.js').SettingsController} */ (settings), null);
}

test('only the latest export can report an error and retry clears it without a modal', async ({window}) => {
    const button = window.document.createElement('a');
    button.id = 'settings-export-button';
    window.document.body.append(button);
    const controller = createController({});
    Reflect.set(controller, '_optionsUtil', null);
    const report = vi.spyOn(log, 'error').mockImplementation(() => {});
    const save = vi.spyOn(controller, '_saveBlob').mockImplementation(() => {});
    /** @type {(error: Error) => void} */
    let rejectFirst = () => {};
    const first = new Promise((_resolve, reject) => { rejectFirst = reject; });
    const failure = new Error('Could not read settings');
    Reflect.set(controller, '_getSettingsExportData', vi.fn()
        .mockReturnValueOnce(first)
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce({}));
    await controller.prepare();

    button.click();
    button.click();
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(failure));
    const alert = window.document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(failure.message);
    rejectFirst(new Error('Old export failed'));
    await first.catch(() => {});
    expect(alert?.textContent).toContain(failure.message);
    expect(save).not.toHaveBeenCalled();

    button.click();
    expect(alert?.textContent).toBe('');
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(report).toHaveBeenCalledOnce();
});

test('export preserves empty and custom Anki templates without changing the source profiles', async ({window}) => {
    vi.stubGlobal('chrome', {
        permissions: {getAll: (/** @type {(value: object) => void} */ done) => done({})},
        runtime: {getURL: () => window.location.href, getManifest: () => ({})},
    });
    const templates = ['', null, 'custom', 'default'];
    const profiles = templates.map((fieldTemplates) => ({options: {anki: {fieldTemplates}}}));
    const controller = createController({
        getOptionsFull: async () => ({profiles}),
        application: {api: {getEnvironmentInfo: async () => ({}), getDefaultAnkiFieldTemplates: async () => 'default'}},
    });
    const data = await controller._getSettingsExportData(new Date());
    expect(data.options.profiles.map(({options}) => options.anki.fieldTemplates)).toEqual(['', null, 'custom', null]);
    expect(profiles.map(({options}) => options.anki.fieldTemplates)).toEqual(templates);
});

test('invalid UTF-8 within a profile name cannot silently replace settings', async ({window}) => {
    const setAllSettings = vi.fn();
    const controller = createController({setAllSettings});
    const options = {version: 1, profileCurrent: 0, profiles: [{name: '日本', options: {general: {enable: true}}}]};
    const update = vi.fn(async (/** @type {unknown} */ value) => value);
    Reflect.set(controller, '_optionsUtil', {getDefault: () => options, update});
    vi.spyOn(DictionaryController, 'ensureDictionarySettings').mockResolvedValue();
    const json = JSON.stringify({version: 0, options});
    const bytes = new TextEncoder().encode(json);
    bytes[bytes.findIndex((byte) => byte >= 0x80)] = 0xff;
    await expect(controller._importSettingsFile(new window.File([bytes], 'broken.json'))).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
    expect(setAllSettings).not.toHaveBeenCalled();

    await controller._importSettingsFile(new window.File([json], 'valid.json'));
    expect(setAllSettings).toHaveBeenCalledExactlyOnceWith(options);
});
