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

import {describe, expect, vi} from 'vitest';
import {NestedPopupsController} from '../ext/js/pages/settings/nested-popups-controller.js';
import {createDomTest} from './fixtures/dom-test.js';

const test = createDomTest();

describe('NestedPopupsController', () => {
    /**
     * @param {import('jsdom').DOMWindow} window
     * @returns {{state: {profileId: string}, controller: NestedPopupsController, render: (depth: number) => void, setProfileSetting: ReturnType<typeof vi.fn>, getOptions: ReturnType<typeof vi.fn>}}
     */
    function setup(window) {
        window.document.body.innerHTML = '<input id="nested-popups-enabled" type="checkbox"><input id="nested-popups-count" type="number"><div id="nested-popups-enabled-more-options"></div>';
        const state = {index: 0, profileId: 'a'};
        const getOptions = vi.fn().mockResolvedValue({scanning: {popupNestingMaxDepth: 2}});
        const setProfileSetting = vi.fn().mockResolvedValue([{result: 1}]);
        const settings = {getOptions, getOptionsContext: () => ({...state}), setProfileSetting, on: vi.fn()};
        const controller = new NestedPopupsController(/** @type {import('../ext/js/pages/settings/settings-controller.js').SettingsController} */ (/** @type {unknown} */ (settings)));
        const render = (/** @type {number} */ depth) => controller._onOptionsChanged({
            options: /** @type {import('settings').ProfileOptions} */ ({scanning: {popupNestingMaxDepth: depth}}),
            optionsContext: {...state},
        });
        return {state, controller, render, setProfileSetting, getOptions};
    }

    test('embedded save errors restore the last acknowledged depth', async ({window}) => {
        const {controller, setProfileSetting} = setup(window);
        await controller.prepare();
        setProfileSetting.mockResolvedValueOnce([{error: {name: 'Error', message: 'Save denied', stack: ''}}]);
        await expect(controller._setPopupNestingMaxDepth(0)).rejects.toThrow('Save denied');
        expect(controller._nestedPopupsCount.value).toBe('2');
        expect(controller._nestedPopupsEnabled.checked).toBe(true);
    });

    test('two rapid failed changes restore the saved value, never a failed optimistic edit', async ({window}) => {
        const {controller, setProfileSetting} = setup(window);
        await controller.prepare();
        const gate = Promise.withResolvers();
        setProfileSetting.mockReturnValueOnce(gate.promise).mockRejectedValueOnce(new Error('second'));
        const first = controller._setPopupNestingMaxDepth(4).catch(() => {});
        const next = controller._setPopupNestingMaxDepth(0).catch(() => {});
        await Promise.resolve();
        expect(setProfileSetting).toHaveBeenCalledOnce();
        expect(controller._nestedPopupsEnabled.checked).toBe(false);
        gate.reject(new Error('first'));
        await Promise.all([first, next]);
        expect(controller._nestedPopupsCount.value).toBe('2');
    });

    test('a profile replacement retires queued edits and protects the latest UI against rollback', async ({window}) => {
        const {controller, setProfileSetting, render, state} = setup(window);
        await controller.prepare();
        const gate = Promise.withResolvers();
        setProfileSetting.mockReturnValueOnce(gate.promise);
        const first = controller._setPopupNestingMaxDepth(3).catch(() => {});
        await Promise.resolve();
        const second = controller._setPopupNestingMaxDepth(4);
        state.profileId = 'b';
        render(7);
        gate.reject(new Error('old profile'));
        await Promise.all([first, second]);
        expect(controller._nestedPopupsCount.value).toBe('7');
        expect(setProfileSetting).toHaveBeenCalledOnce();
    });

    test('a late startup read cannot replace a newer options event', async ({window}) => {
        const {controller, getOptions, render} = setup(window);
        const gate = Promise.withResolvers();
        getOptions.mockReturnValueOnce(gate.promise);
        const preparing = controller.prepare();
        render(8);
        gate.resolve({scanning: {popupNestingMaxDepth: 1}});
        await preparing;
        expect(controller._nestedPopupsCount.value).toBe('8');
    });

    test('restores the previous nesting UI when saving fails', async ({window}) => {
        window.document.body.innerHTML = `
            <input id="nested-popups-enabled" type="checkbox">
            <input id="nested-popups-count" type="number">
            <div id="nested-popups-enabled-more-options" hidden></div>
        `;

        const setProfileSetting = vi.fn().mockRejectedValue(new Error('save failed'));
        const settingsController = {
            getOptions: vi.fn().mockResolvedValue({scanning: {popupNestingMaxDepth: 2}}),
            getOptionsContext: vi.fn(() => ({index: 0})),
            setProfileSetting,
            on: vi.fn(),
        };
        const controller = new NestedPopupsController(/** @type {any} */ (settingsController));

        await controller.prepare();
        await expect(controller._setPopupNestingMaxDepth(1)).rejects.toThrow('save failed');

        expect((/** @type {HTMLInputElement} */ (window.document.querySelector('#nested-popups-enabled'))).checked).toBe(true);
        expect((/** @type {HTMLInputElement} */ (window.document.querySelector('#nested-popups-count'))).value).toBe('2');
        expect((/** @type {HTMLElement} */ (window.document.querySelector('#nested-popups-enabled-more-options'))).hidden).toBe(false);
    });
});
