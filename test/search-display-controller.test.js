/*
 * Copyright (C) 2023-2026  Yomitan Authors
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

import {readFile} from 'node:fs/promises';
import {afterAll, afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
import {Application} from '../ext/js/application.js';
import {Backend} from '../ext/js/background/backend.js';
import {API} from '../ext/js/comm/api.js';
import {CrossFrameAPI} from '../ext/js/comm/cross-frame-api.js';
import {ExtensionError} from '../ext/js/core/extension-error.js';
import {JsonSchema} from '../ext/js/data/json-schema.js';
import {OptionsUtil} from '../ext/js/data/options-util.js';
import {DisplayAudio} from '../ext/js/display/display-audio.js';
import {Display} from '../ext/js/display/display.js';
import {SearchDisplayController} from '../ext/js/display/search-display-controller.js';
import {SearchPersistentStateController} from '../ext/js/display/search-persistent-state-controller.js';
import {DocumentFocusController} from '../ext/js/dom/document-focus-controller.js';
import {querySelectorNotNull} from '../ext/js/dom/query-selector.js';
import {WebExtension} from '../ext/js/extension/web-extension.js';
import {HotkeyHandler} from '../ext/js/input/hotkey-handler.js';
import {dictionaryRow} from './fixtures/dictionary-settings-harness.js';
import {setupDomTest} from './fixtures/dom-test.js';

const documentSearchDisplayControllerEnv = await setupDomTest('ext/search.html');

const {window, teardown} = documentSearchDisplayControllerEnv;

const {document} = window;

const frameId = 1;
const tabId = 1;
const webExtension = new WebExtension();
const hotkeyHandler = new HotkeyHandler();
const documentFocusController = new DocumentFocusController();
const displayPageType = 'search';
const api = new API(webExtension);
const crossFrameAPI = new CrossFrameAPI(api, tabId, frameId);
const application = new Application(api, crossFrameAPI);
const display = new Display(application, displayPageType, documentFocusController, hotkeyHandler);
const displayAudio = new DisplayAudio(display);
const searchPersistentStateController = new SearchPersistentStateController();

const searchDisplayController = new SearchDisplayController(display, displayAudio, searchPersistentStateController);

/**
 * @param {string} name
 * @returns {import('settings').Profile}
 */
function createProfile(name) {
    return /** @type {import('settings').Profile} */ (/** @type {unknown} */ ({id: name, name, conditionGroups: [], options: {}}));
}

/**
 * @param {number} profileCurrent
 * @returns {import('settings').Options}
 */
function createOptions(profileCurrent) {
    return /** @type {import('settings').Options} */ (/** @type {unknown} */ ({
        profileCurrent,
        profiles: [createProfile('Default'), createProfile('Mining')],
    }));
}


const onKeyDownMethod = searchDisplayController._onKeyDown.bind(searchDisplayController);

const onSearchMethod = searchDisplayController._onSearch.bind(searchDisplayController);

const onSearchKeydownMethod = searchDisplayController._onSearchKeydown.bind(searchDisplayController);

/**
 * @type {HTMLInputElement}
 */
const queryInput = querySelectorNotNull(document, '#search-textbox');

const focusSpy = vi.spyOn(queryInput, 'focus');

describe('Keyboard Event Handling', () => {
    beforeEach(() => {
        Reflect.set(searchDisplayController, '_profileSelectProfiles', createOptions(0).profiles);
    });
    afterAll(() => teardown(global));
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const validKeypressEvents = [
        new KeyboardEvent('keydown', {key: 'a', ctrlKey: false, metaKey: false, altKey: false}),
        new KeyboardEvent('keydown', {key: 'Backspace'}),
        new KeyboardEvent('keydown', {key: 'Backspace', ctrlKey: true, metaKey: false, altKey: false}),
    ];

    const invalidKeypressEvents = [
        new KeyboardEvent('keydown', {key: '', ctrlKey: true, metaKey: false, altKey: false}),
        new KeyboardEvent('keydown', {key: '', ctrlKey: false, metaKey: true, altKey: false}),
        new KeyboardEvent('keydown', {key: '', ctrlKey: false, metaKey: false, altKey: true}),
        new KeyboardEvent('keydown', {key: ' ', ctrlKey: false, metaKey: false, altKey: false}),
        new KeyboardEvent('keydown', {key: 'a', ctrlKey: true, metaKey: false, altKey: false}),
        new KeyboardEvent('keydown', {key: 'a', ctrlKey: false, metaKey: true, altKey: false}),
        new KeyboardEvent('keydown', {key: 'a', ctrlKey: false, metaKey: false, altKey: true}),
        new KeyboardEvent('keydown', {key: 'Backspace', ctrlKey: false, metaKey: true, altKey: false}),
        new KeyboardEvent('keydown', {key: 'Backspace', ctrlKey: false, metaKey: false, altKey: true}),
        new KeyboardEvent('keydown', {key: 'ArrowDown'}),
    ];

    test('should test that onKeyDown function focuses input for valid keys', () => {
        for (const event of validKeypressEvents) {
            queryInput.blur();
            onKeyDownMethod(event);
        }

        expect(focusSpy.mock.calls.length).toBe(validKeypressEvents.length);
        focusSpy.mockReset();
    });


    test('should test that onKeyDown function does not focus input for invalid keys', () => {
        for (const event of invalidKeypressEvents) {
            queryInput.blur();
            onKeyDownMethod(event);
        }

        expect(focusSpy.mock.calls.length).toBe(0);
    });

    test('search controls expose native accessible names and mobile search semantics', () => {
        expect(queryInput.getAttribute('aria-label')).toBe('Search Japanese dictionary');
        expect(queryInput.getAttribute('aria-controls')).toBe('dictionary-entries');
        expect(queryInput.getAttribute('enterkeyhint')).toBe('search');
        expect(queryInput.getAttribute('spellcheck')).toBe('false');
        expect(querySelectorNotNull(document, '#profile-select').getAttribute('aria-label')).toBe('Search profile');
        expect(querySelectorNotNull(document, '#query-parser-mode-select').getAttribute('aria-label')).toBe('Parser');
        expect(querySelectorNotNull(document, '#wanakana-enable').getAttribute('aria-label')).toBe('Automatic kana conversion');
        expect(querySelectorNotNull(document, '#sticky-header-enable').getAttribute('aria-label')).toBe('Sticky search header');
        expect(querySelectorNotNull(document, '#no-results').getAttribute('role')).toBe('status');
        expect(querySelectorNotNull(document, '#no-dictionaries').getAttribute('role')).toBe('status');
        for (const [selector, label] of [
            ['#clear-button', 'Clear search'],
            ['#search-back-button', 'Back in search history'],
            ['#search-button', 'Search'],
            ['#search-settings-button', 'Search settings'],
        ]) {
            const control = querySelectorNotNull(document, selector);
            expect(control.tagName).toBe('BUTTON');
            expect(control.getAttribute('aria-label')).toBe(label);
            expect(control.querySelector('.icon')?.getAttribute('aria-hidden')).toBe('true');
        }
    });

    test('search controls retain touch targets and visible keyboard focus', async () => {
        const css = await readFile(new URL('../ext/css/search.css', import.meta.url), 'utf8');
        expect(css).toContain('width: max(2.5em, 44px)');
        expect(css).toContain('min-height: var(--search-textbox-min-height)');
        expect(css).toContain('#search-textbox:focus-visible');
        expect(css).toContain('#search-settings-button:focus-visible');
        expect(css).toContain('outline: 2px solid var(--accent-color)');
    });

    test('live search character limit counts supplementary Unicode as one character', () => {
        vi.useFakeTimers();
        const searchSpy = vi.spyOn(searchDisplayController, '_search').mockImplementation(() => {});
        const invalidateSpy = vi.spyOn(display, 'invalidateSearchDraft').mockImplementation(() => {});
        try {
            queryInput.value = '𠮷'.repeat(256);
            searchDisplayController._scheduleLiveSearch();
            vi.advanceTimersByTime(100);
            expect(searchSpy).toHaveBeenCalledOnce();
            expect(searchSpy).toHaveBeenCalledWith(false, 'overwrite', true, null, true);
            expect(invalidateSpy).toHaveBeenCalledOnce();

            searchSpy.mockClear();
            invalidateSpy.mockClear();
            queryInput.value = '𠮷'.repeat(257);
            searchDisplayController._scheduleLiveSearch();
            vi.advanceTimersByTime(100);
            expect(searchSpy).not.toHaveBeenCalled();
            expect(invalidateSpy).toHaveBeenCalledOnce();
        } finally {
            searchDisplayController._cancelLiveSearch();
            vi.useRealTimers();
        }
    });

    test('search button click dispatches search', () => {
        const searchSpy = vi.spyOn(searchDisplayController, '_search').mockImplementation(() => {});
        const preventDefault = vi.fn();
        const event = /** @type {MouseEvent} */ (/** @type {unknown} */ ({
            preventDefault,
        }));
        onSearchMethod(event);
        expect(preventDefault).toHaveBeenCalledTimes(1);
        expect(searchSpy).toHaveBeenCalledTimes(1);
        expect(searchSpy).toHaveBeenCalledWith(true, 'new', true, null);
        searchSpy.mockRestore();
    });

    test('enter keydown dispatches search and prevents default behavior', () => {
        const searchSpy = vi.spyOn(searchDisplayController, '_search').mockImplementation(() => {});
        const blurSpy = vi.spyOn(display, 'blurElement').mockImplementation(() => {});
        const preventDefault = vi.fn();
        const stopImmediatePropagation = vi.fn();
        const event = /** @type {KeyboardEvent} */ (/** @type {unknown} */ ({
            isComposing: false,
            keyCode: 13,
            code: 'Enter',
            key: 'Enter',
            shiftKey: false,
            currentTarget: queryInput,
            preventDefault,
            stopImmediatePropagation,
        }));
        onSearchKeydownMethod(event);
        expect(preventDefault).toHaveBeenCalledTimes(1);
        expect(stopImmediatePropagation).toHaveBeenCalledTimes(1);
        expect(blurSpy).toHaveBeenCalledTimes(1);
        expect(searchSpy).toHaveBeenCalledTimes(1);
        expect(searchSpy).toHaveBeenCalledWith(true, 'new', true, null);
        blurSpy.mockRestore();
        searchSpy.mockRestore();
    });

    test('dictionary database updates refresh options and rerun the active display search', async () => {
        const updateOptionsSpy = vi.spyOn(display, 'updateOptions').mockResolvedValue(void 0);
        const searchLastSpy = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        Reflect.set(display, '_contentType', 'terms');
        queryInput.value = '暗記';

        await searchDisplayController._refreshAfterDictionaryDatabaseUpdate();

        expect(updateOptionsSpy).toHaveBeenCalledTimes(1);
        expect(searchLastSpy).toHaveBeenCalledTimes(1);
        expect(searchLastSpy).toHaveBeenCalledWith(false, true);
    });

    test('overlapping dictionary and options refreshes rerun the active query only once', async () => {
        const options = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
        vi.spyOn(display, 'updateOptions').mockReturnValueOnce(options.promise).mockResolvedValue(void 0);
        const searchLast = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        Reflect.set(display, '_contentType', 'terms');
        const pending = searchDisplayController._refreshAfterDictionaryDatabaseUpdate();
        await searchDisplayController._refreshAfterOptionsUpdate();
        options.resolve();
        await pending;
        expect(searchLast).toHaveBeenCalledExactlyOnceWith(false, true);
    });

    test('a delayed refresh cannot clear history after a newer navigation', async () => {
        const options = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
        vi.spyOn(display, 'updateOptions').mockReturnValueOnce(options.promise);
        const searchLast = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        Reflect.set(display, '_contentType', 'terms');
        const pending = searchDisplayController._refreshAfterOptionsUpdate();
        Reflect.set(display, '_setContentToken', {});
        options.resolve();
        await pending;
        expect(searchLast).not.toHaveBeenCalled();
    });

    test('automatic refresh does not resurrect the previous lookup while a long paste awaits submission', async () => {
        vi.spyOn(display, 'updateOptions').mockResolvedValue(void 0);
        vi.spyOn(display, 'invalidateSearchDraft').mockImplementation(() => {});
        const searchLast = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        Reflect.set(display, '_contentType', 'terms');
        queryInput.value = '日'.repeat(257);
        try {
            searchDisplayController._scheduleLiveSearch();
            await searchDisplayController._refreshAfterOptionsUpdate();
            expect(searchLast).not.toHaveBeenCalled();
        } finally {
            searchDisplayController._cancelLiveSearch();
        }
    });

    test('options updates rerun visible results even if the textbox has been cleared locally', async () => {
        const updateOptionsSpy = vi.spyOn(display, 'updateOptions').mockResolvedValue(void 0);
        const searchLastSpy = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        Reflect.set(display, '_contentType', 'terms');
        queryInput.value = '';

        await searchDisplayController._refreshAfterOptionsUpdate();

        expect(updateOptionsSpy).toHaveBeenCalledTimes(1);
        expect(searchLastSpy).toHaveBeenCalledTimes(1);
        expect(searchLastSpy).toHaveBeenCalledWith(false, true);
    });

    test('enabling the first dictionary clears the empty Search warning with both options listeners active', async () => {
        const app = new Application(api, crossFrameAPI);
        const page = new Display(app, 'search', documentFocusController, new HotkeyHandler());
        const controller = new SearchDisplayController(page, new DisplayAudio(page), new SearchPersistentStateController());
        app.on('optionsUpdated', page._onOptionsUpdated.bind(page));
        app.on('optionsUpdated', controller._onOptionsUpdated.bind(controller));
        vi.spyOn(page, '_setTheme').mockImplementation(() => {});
        vi.spyOn(page, '_updateNestedFrontend').mockResolvedValue();
        vi.spyOn(page, '_updateContentTextScanner').mockImplementation(() => {});
        const optionsUtil = new OptionsUtil();
        optionsUtil._optionsSchema = new JsonSchema(JSON.parse(await readFile('ext/data/schemas/options-schema.json', 'utf8')));
        const options = optionsUtil.getDefault().profiles[0].options;
        options.dictionaries = [dictionaryRow('Test', {enabled: false})];
        page._options = options;
        page._clearContent();
        /** @type {HTMLElement} */
        const warning = querySelectorNotNull(document, '#no-dictionaries');
        expect(warning.hidden).toBe(false);

        const enabled = {profileId: 'test', options: {...options, dictionaries: [dictionaryRow('Test')]}};
        const delayed = /** @type {PromiseWithResolvers<typeof enabled>} */ (Promise.withResolvers());
        const getProfile = vi.spyOn(api, 'optionsGetProfile').mockResolvedValueOnce(enabled).mockReturnValue(delayed.promise);
        const refresh = vi.spyOn(page, 'updateOptions');
        app.trigger('optionsUpdated', {source: 'settings'});
        // Deliver responses in request order, as separate extension messages.
        await refresh.mock.results[0].value;
        delayed.resolve(enabled);
        await Promise.all(refresh.mock.results.map(({value}) => value));
        expect(page.getOptions()?.dictionaries[0].enabled).toBe(true);
        expect(warning.hidden).toBe(true);
        expect(getProfile).toHaveBeenCalledOnce();
    });

    test('the empty Search page leaves options and database refreshes to Display and preserves drafts', async () => {
        const updateOptionsSpy = vi.spyOn(display, 'updateOptions').mockResolvedValue(void 0);
        const searchLastSpy = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        Reflect.set(display, '_contentType', 'clear');
        queryInput.value = 'unsent query';

        await searchDisplayController._refreshAfterOptionsUpdate();
        await searchDisplayController._refreshAfterDictionaryDatabaseUpdate();

        expect(updateOptionsSpy).not.toHaveBeenCalled();
        expect(searchLastSpy).not.toHaveBeenCalled();
        expect(queryInput.value).toBe('unsent query');
    });

    test('options updates do not touch the dedicated search page while it is showing unloaded state', async () => {
        const updateOptionsSpy = vi.spyOn(display, 'updateOptions').mockResolvedValue(void 0);
        const searchLastSpy = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        Reflect.set(display, '_contentType', 'unloaded');

        await searchDisplayController._refreshAfterOptionsUpdate();

        expect(updateOptionsSpy).not.toHaveBeenCalled();
        expect(searchLastSpy).not.toHaveBeenCalled();
    });

    test('options update refresh failures are logged instead of escaping', async () => {
        const updateOptionsSpy = vi.spyOn(display, 'updateOptions').mockRejectedValue(new Error('refresh failed'));
        const searchLastSpy = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        const logErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        Reflect.set(display, '_contentType', 'terms');

        searchDisplayController._onOptionsUpdated();
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });

        expect(updateOptionsSpy).toHaveBeenCalledTimes(1);
        expect(searchLastSpy).not.toHaveBeenCalled();
        expect(logErrorSpy).toHaveBeenCalled();
    });

    test('dictionary database update refresh failures are logged instead of escaping', async () => {
        Reflect.set(display, '_contentType', 'terms');
        const updateOptionsSpy = vi.spyOn(display, 'updateOptions').mockRejectedValue(new Error('refresh failed'));
        const searchLastSpy = vi.spyOn(display, 'searchLast').mockImplementation(() => {});
        const logErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        searchDisplayController._onDatabaseUpdated({type: 'dictionary', cause: 'import'});
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });

        expect(updateOptionsSpy).toHaveBeenCalledTimes(1);
        expect(searchLastSpy).not.toHaveBeenCalled();
        expect(logErrorSpy).toHaveBeenCalled();
    });

    test('failed search-page profile selection refreshes the persisted selection and logs the error', async () => {
        const updateProfileSelectSpy = vi.spyOn(searchDisplayController, '_updateProfileSelect').mockResolvedValue(void 0);
        const setDefaultProfileIndexSpy = vi.spyOn(searchDisplayController, '_setDefaultProfileIndex').mockRejectedValue(new Error('profile save failed'));
        const logErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        Reflect.set(searchDisplayController, '_profileSelectProfiles', createOptions(0).profiles);
        vi.spyOn(display.application.api, 'optionsGetFull').mockResolvedValue(createOptions(0));

        searchDisplayController._onProfileSelectChangeEvent(/** @type {Event} */ (/** @type {unknown} */ ({
            currentTarget: {value: '1'},
        })));
        await new Promise((resolve) => { setTimeout(resolve, 0); });

        expect(setDefaultProfileIndexSpy).toHaveBeenCalledWith(1, 'Mining');
        expect(updateProfileSelectSpy).toHaveBeenCalledOnce();
        expect(logErrorSpy).toHaveBeenCalled();
    });

    test('search-page profile selection ignores out-of-range indices', async () => {
        const setDefaultProfileIndexSpy = vi.spyOn(searchDisplayController, '_setDefaultProfileIndex').mockResolvedValue(void 0);
        Reflect.set(searchDisplayController, '_profileSelectProfiles', createOptions(0).profiles);
        vi.spyOn(display.application.api, 'optionsGetFull').mockResolvedValue(createOptions(0));

        await searchDisplayController._onProfileSelectChange(/** @type {Event} */ (/** @type {unknown} */ ({
            currentTarget: {value: '2'},
        })));

        expect(setDefaultProfileIndexSpy).not.toHaveBeenCalled();
    });


    test('profile selection propagates a per-setting backend rejection', async () => {
        const failure = ExtensionError.serialize(new Error('invalid profile'));
        vi.spyOn(display.application.api, 'modifySettings').mockResolvedValue([{error: failure}]);

        await expect(searchDisplayController._setDefaultProfileIndex(1)).rejects.toThrow('invalid profile');
    });

    test('overlapping profile selections persist in order with the newest choice last', async () => {
        const pending = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
        const started = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
        Reflect.set(searchDisplayController, '_profileSelectProfiles', createOptions(0).profiles);
        vi.spyOn(display.application.api, 'optionsGetFull').mockResolvedValue(createOptions(0));
        const saveSpy = vi.spyOn(searchDisplayController, '_setDefaultProfileIndex')
            .mockImplementationOnce(async () => {
                started.resolve();
                await pending.promise;
            })
            .mockResolvedValueOnce(void 0);

        const first = searchDisplayController._onProfileSelectChange(/** @type {Event} */ (/** @type {unknown} */ ({
            currentTarget: {value: '1'},
        })));
        await started.promise;
        const second = searchDisplayController._onProfileSelectChange(/** @type {Event} */ (/** @type {unknown} */ ({
            currentTarget: {value: '0'},
        })));
        pending.resolve();
        await Promise.all([first, second]);

        expect(saveSpy.mock.calls).toStrictEqual([[1, 'Mining'], [0, 'Default']]);
    });

    test('superseded selection is retired while waiting on profile options', async () => {
        Reflect.set(searchDisplayController, '_profileSelectProfiles', createOptions(0).profiles);
        const pending = /** @type {PromiseWithResolvers<import('settings').Options>} */ (Promise.withResolvers());
        vi.spyOn(display.application.api, 'optionsGetFull')
            .mockReturnValueOnce(pending.promise)
            .mockResolvedValueOnce(createOptions(0));
        const saveSpy = vi.spyOn(searchDisplayController, '_setDefaultProfileIndex').mockResolvedValue(void 0);

        const first = searchDisplayController._onProfileSelectChange(/** @type {Event} */ (/** @type {unknown} */ ({
            currentTarget: {value: '1'},
        })));
        await Promise.resolve();
        const second = searchDisplayController._onProfileSelectChange(/** @type {Event} */ (/** @type {unknown} */ ({
            currentTarget: {value: '0'},
        })));
        pending.resolve(createOptions(0));
        await Promise.all([first, second]);

        expect(saveSpy).toHaveBeenCalledOnce();
        expect(saveSpy).toHaveBeenCalledWith(0, 'Default');
    });

    test('stale search-page profile-select refresh does not overwrite newer options', async () => {
        const firstRefreshDeferred = Promise.withResolvers();
        const secondRefreshDeferred = Promise.withResolvers();
        Reflect.set(searchDisplayController, '_profileSelectRefreshGeneration', 0);
        vi.spyOn(display.application.api, 'optionsGetFull')
            .mockImplementationOnce(() => firstRefreshDeferred.promise)
            .mockImplementationOnce(() => secondRefreshDeferred.promise);

        const firstRefresh = searchDisplayController._updateProfileSelect();
        const secondRefresh = searchDisplayController._updateProfileSelect();
        secondRefreshDeferred.resolve(createOptions(1));
        await secondRefresh;
        firstRefreshDeferred.resolve(createOptions(0));
        await firstRefresh;

        expect(searchDisplayController._profileSelect.value).toBe('1');
    });
    test.each([
        {text: '𠮟る', limit: 1, expected: '𠮟'},
        {text: '日𠮟る', limit: 2, expected: '日𠮟'},
        {text: '𠮟る人', limit: 2, expected: '𠮟る'},
        {text: '日本語', limit: 2, expected: '日本'},
        {text: '𠮟る', limit: 0, expected: ''},
    ])('clipboard search limits count complete characters: $text / $limit', async ({text, limit, expected}) => {
        vi.spyOn(display, 'getOptions').mockReturnValue(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({
            general: {language: 'ja'},
            clipboard: {autoSearchContent: true, maximumSearchLength: limit},
        })));
        const search = vi.spyOn(searchDisplayController, '_search').mockImplementation(() => {});
        await searchDisplayController._updateSearchFromClipboard(text, false, false);

        expect(queryInput.value).toBe(expected);
        expect(search).toHaveBeenCalledExactlyOnceWith(false, 'clear', true, ['clipboard']);
    });

    test('delayed clipboard validation cannot replace a query edited by the user', async () => {
        const check = /** @type {PromiseWithResolvers<boolean>} */ (Promise.withResolvers());
        vi.spyOn(display.application.api, 'isTextLookupWorthy').mockReturnValue(check.promise);
        vi.spyOn(display, 'getOptions').mockReturnValue(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({
            general: {language: 'ja'},
            clipboard: {autoSearchContent: true, maximumSearchLength: 100},
        })));
        const searchSpy = vi.spyOn(searchDisplayController, '_search').mockImplementation(() => {});
        const previousMonitor = searchDisplayController._clipboardMonitorEnabled;
        searchDisplayController._clipboardMonitorEnabled = true;
        try {
            queryInput.value = 'earlier text';
            const pending = searchDisplayController._updateSearchFromClipboard('clipboard', true, true);
            queryInput.value = 'user typing';
            searchDisplayController._onSearchInput(/** @type {InputEvent} */ (/** @type {unknown} */ ({
                currentTarget: queryInput,
                isComposing: false,
            })));
            check.resolve(true);
            await pending;
            expect(queryInput.value).toBe('user typing');
            expect(searchSpy).not.toHaveBeenCalled();
        } finally {
            searchDisplayController._cancelLiveSearch();
            searchDisplayController._clipboardMonitorEnabled = previousMonitor;
        }
    });

    test('a newer clipboard lookup wins even when its validation resolves first', async () => {
        const first = /** @type {PromiseWithResolvers<boolean>} */ (Promise.withResolvers());
        const second = /** @type {PromiseWithResolvers<boolean>} */ (Promise.withResolvers());
        vi.spyOn(display.application.api, 'isTextLookupWorthy')
            .mockReturnValueOnce(first.promise)
            .mockReturnValueOnce(second.promise);
        vi.spyOn(display, 'getOptions').mockReturnValue(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({
            general: {language: 'ja'},
            clipboard: {autoSearchContent: true, maximumSearchLength: 100},
        })));
        const searchSpy = vi.spyOn(searchDisplayController, '_search').mockImplementation(() => {});
        const previousMonitor = searchDisplayController._clipboardMonitorEnabled;
        searchDisplayController._clipboardMonitorEnabled = true;
        try {
            queryInput.value = '';
            const older = searchDisplayController._updateSearchFromClipboard('old', true, true);
            const newer = searchDisplayController._updateSearchFromClipboard('new', true, true);
            second.resolve(true);
            await newer;
            first.resolve(true);
            await older;
            expect(queryInput.value).toBe('new');
            expect(searchSpy).toHaveBeenCalledOnce();
        } finally {
            searchDisplayController._clipboardMonitorEnabled = previousMonitor;
        }
    });

    test('paste only takes over noneditable surfaces with usable text', () => {
        const searchSpy = vi.spyOn(searchDisplayController, '_search').mockImplementation(() => {});
        /**
         * @param {Element} target
         * @param {string} text
         * @returns {ClipboardEvent}
         */
        const createEvent = (target, text) => /** @type {ClipboardEvent} */ (/** @type {unknown} */ ({
            target,
            defaultPrevented: false,
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
            clipboardData: {getData: vi.fn(() => text)},
        }));
        const editable = document.createElement('input');
        const editablePaste = createEvent(editable, 'should stay in the input');
        searchDisplayController._onPaste(editablePaste);
        expect(editablePaste.preventDefault).not.toHaveBeenCalled();
        expect(searchSpy).not.toHaveBeenCalled();

        const emptyPaste = createEvent(document.body, '');
        searchDisplayController._onPaste(emptyPaste);
        expect(emptyPaste.preventDefault).not.toHaveBeenCalled();
        expect(searchSpy).not.toHaveBeenCalled();

        const pagePaste = createEvent(document.body, 'lookup this');
        searchDisplayController._onPaste(pagePaste);
        expect(pagePaste.preventDefault).toHaveBeenCalledOnce();
        expect(pagePaste.stopPropagation).toHaveBeenCalledOnce();
        expect(searchSpy).toHaveBeenCalledOnce();
        expect(queryInput.value).toBe('lookup this');
    });

    test.each([true, false])('a reordered rendered profile is selected by identity (stable ID=%s)', async (withId) => {
        const selected = {name: 'Selected', ...(withId ? {id: 'selected'} : {})};
        const other = {name: 'Other', ...(withId ? {id: 'other'} : {})};
        Reflect.set(searchDisplayController, '_profileSelectProfiles', [selected, other]);
        vi.spyOn(display.application.api, 'optionsGetFull').mockResolvedValue(/** @type {import('settings').Options} */ (/** @type {unknown} */ ({profiles: [other, selected]})));
        const save = vi.spyOn(searchDisplayController, '_setDefaultProfileIndex').mockResolvedValue(void 0);
        await searchDisplayController._onProfileSelectChange(/** @type {Event} */ (/** @type {unknown} */ ({currentTarget: {value: '0'}})));
        expect(save).toHaveBeenCalledExactlyOnceWith(1, withId ? 'selected' : undefined);
    });

    test('a replacement at the same index cannot receive a removed rendered selection', async () => {
        Reflect.set(searchDisplayController, '_profileSelectProfiles', [{id: 'removed', name: 'Selected'}]);
        vi.spyOn(display.application.api, 'optionsGetFull').mockResolvedValue(/** @type {import('settings').Options} */ (/** @type {unknown} */ ({profiles: [{id: 'replacement', name: 'Other'}]})));
        const save = vi.spyOn(searchDisplayController, '_setDefaultProfileIndex').mockResolvedValue(void 0);
        const refresh = vi.spyOn(searchDisplayController, '_updateProfileSelect').mockResolvedValue(void 0);
        await expect(searchDisplayController._onProfileSelectChange(/** @type {Event} */ (/** @type {unknown} */ ({currentTarget: {value: '0'}}))))
            .rejects.toThrow('Selected search profile is no longer available');
        expect(save).not.toHaveBeenCalled();
        expect(refresh).toHaveBeenCalledOnce();
    });

    test.each(/** @type {[change: 'reorder'|'delete', modification: import('settings-modifications').ScopedModification][]} */ ([
        ['reorder', {action: 'swapProfiles', profileId1: 'Default', profileId2: 'Mining', scope: 'global', optionsContext: null}],
        ['delete', {action: 'deleteProfile', profileId: 'Mining', scope: 'global', optionsContext: null}],
    ]))('search profile selection resolves identity inside the settings mutation after a concurrent %s', async (change, modification) => {
        const options = createOptions(0);
        const backend = /** @type {Backend} */ (Object.create(Backend.prototype));
        Reflect.set(backend, '_options', options);
        vi.spyOn(backend, '_getModifySettingObject').mockImplementation(() => backend._getOptionsFull(false));
        vi.spyOn(backend, '_saveOptions').mockImplementation(async (_source, nextOptions) => { Reflect.set(backend, '_options', nextOptions); });
        Reflect.set(searchDisplayController, '_profileSelectProfiles', structuredClone(options.profiles));
        vi.spyOn(display.application.api, 'optionsGetFull').mockResolvedValue(structuredClone(options));
        const refresh = vi.spyOn(searchDisplayController, '_updateProfileSelect').mockResolvedValue();
        vi.spyOn(display.application.api, 'modifySettings').mockImplementation(async (targets, source) => {
            const changeResult = await backend._modifySettings([modification], 'settings');
            expect(changeResult[0]).toEqual({result: true});
            return await backend._modifySettings(targets, source);
        });

        const selection = searchDisplayController._onProfileSelectChange(/** @type {Event} */ (/** @type {unknown} */ ({currentTarget: {value: '1'}})));
        if (change === 'delete') {
            await expect(selection).rejects.toThrow('Profile identity changed');
            expect(refresh).toHaveBeenCalledOnce();
        } else {
            await selection;
            expect(refresh).not.toHaveBeenCalled();
        }
        const persisted = backend._getOptionsFull(false);
        expect(persisted.profiles[persisted.profileCurrent].id).toBe(change === 'reorder' ? 'Mining' : 'Default');
    });
});
