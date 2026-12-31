/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {afterEach, expect, vi} from 'vitest';
import {DisplayAudio} from '../ext/js/display/display-audio.js';
import {Display} from '../ext/js/display/display.js';
import {SearchDisplayController} from '../ext/js/display/search-display-controller.js';
import {SearchPersistentStateController} from '../ext/js/display/search-persistent-state-controller.js';
import {DocumentFocusController} from '../ext/js/dom/document-focus-controller.js';
import {HotkeyHandler} from '../ext/js/input/hotkey-handler.js';
import {createDomTest} from './fixtures/dom-test.js';

const test = createDomTest('ext/search.html');
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

/** @returns {Promise<{controller: SearchDisplayController, display: Display, publish: import('vitest').MockInstance<Display['setContent']>}>} */
async function setup() {
    vi.stubGlobal('chrome', {runtime: {onMessage: {addListener: vi.fn()}}});
    const application = /** @type {import('../ext/js/application.js').Application} */ (/** @type {unknown} */ ({
        api: {clipboardGet: vi.fn(), isTextLookupWorthy: vi.fn()},
        tabId: 1,
        frameId: 0,
        on: vi.fn(),
        triggerClosePopups: vi.fn(),
    }));
    const display = new Display(application, 'search', new DocumentFocusController(), new HotkeyHandler());
    display.history.prepare();
    vi.spyOn(display, 'updateOptions').mockResolvedValue();
    const publish = vi.spyOn(display, 'setContent').mockResolvedValue('completed');
    const controller = new SearchDisplayController(display, new DisplayAudio(display), new SearchPersistentStateController());
    await controller.prepare();
    return {controller, display, publish};
}

test.for(['browser', 'button'])('a pending draft cannot overwrite the destination of %s navigation', async (route, {window}) => {
    const {controller, display, publish} = await setup();
    vi.useFakeTimers();
    controller._queryInput.value = 'draft';
    controller._scheduleLiveSearch();
    if (route === 'button') {
        const back = vi.spyOn(display.history, 'back').mockReturnValue(true);
        controller._searchBackButton.click();
        expect(back).toHaveBeenCalledOnce();
    } else {
        window.dispatchEvent(new window.PopStateEvent('popstate'));
    }
    // The visited entry can take longer to look up than the input debounce.
    await vi.advanceTimersByTimeAsync(200);
    expect(publish).not.toHaveBeenCalled();
    display.trigger('contentUpdateStart', {type: 'terms', query: '猫'});
    expect(controller._queryInput.value).toBe('猫');
    controller._queryInput.value = '犬';
    controller._scheduleLiveSearch();
    await vi.advanceTimersByTimeAsync(100);
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({params: {query: '犬'}}));
});

test('a browser navigation retires clipboard validation before the new results arrive', async ({window}) => {
    const {controller, display, publish} = await setup();
    const gate = /** @type {PromiseWithResolvers<boolean>} */ (Promise.withResolvers());
    vi.spyOn(display.application.api, 'isTextLookupWorthy').mockReturnValue(gate.promise);
    vi.spyOn(display, 'getOptions').mockReturnValue(/** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({
        general: {language: 'ja'}, clipboard: {autoSearchContent: true, maximumSearchLength: 100},
    })));
    controller._clipboardMonitorEnabled = true;
    const pending = controller._updateSearchFromClipboard('old', true, true);
    window.dispatchEvent(new window.PopStateEvent('popstate'));
    gate.resolve(true);
    await pending;
    expect(publish).not.toHaveBeenCalled();
});

test('only the initial blank page preserves a draft before any local search submission', async ({window}) => {
    const {controller, display} = await setup();
    controller._queryInput.value = 'draft';
    display.trigger('contentUpdateStart', {type: 'clear', query: ''});
    expect(controller._queryInput.value).toBe('draft');
    display.trigger('contentUpdateStart', {type: 'terms', query: '猫'});
    window.dispatchEvent(new window.PopStateEvent('popstate'));
    display.trigger('contentUpdateStart', {type: 'clear', query: ''});
    expect(controller._queryInput.value).toBe('');
});

test('one editable preview survives refresh and commits even when the last edit beats the debounce', async ({window}) => {
    const {controller, display, publish} = await setup();
    vi.useFakeTimers();
    const input = controller._queryInput;
    display.history.replaceState({}, null, '?query=犬');
    publish.mockImplementationOnce(async ({state, content}) => {
        display.history.pushState(state, content, '?query=小');
        return 'completed';
    });
    input.value = '小';
    controller._scheduleLiveSearch();
    await vi.advanceTimersByTimeAsync(100);
    const first = publish.mock.calls[0][0];
    expect(first).toMatchObject({historyMode: 'new', params: {query: '小'}});
    display.history.replaceState({...first.state}, null, '?query=小&type=terms');
    input.value = '小鳥';
    controller._scheduleLiveSearch();
    await vi.advanceTimersByTimeAsync(100);
    expect(publish.mock.calls[1][0]).toMatchObject({historyMode: 'overwrite', params: {query: '小鳥'}});
    input.value = '小鳥達';
    controller._scheduleLiveSearch();
    controller._searchButton.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(publish).toHaveBeenCalledTimes(3);
    const submitted = publish.mock.calls[2][0];
    expect(submitted).toMatchObject({historyMode: 'overwrite', params: {query: '小鳥達'}});
    display.history.replaceState(submitted.state, submitted.content, '?query=小鳥達');
    input.value = '猫';
    controller._scheduleLiveSearch();
    await vi.advanceTimersByTimeAsync(100);
    expect(publish.mock.calls[3][0]).toMatchObject({historyMode: 'new', params: {query: '猫'}});
    expect(new URL(window.location.href).searchParams.get('query')).toBe('小鳥達');
});

test('a new live search after Back branches from the revisited preview', async ({window}) => {
    const {controller, display, publish} = await setup();
    vi.useFakeTimers();
    controller._queryInput.value = '猫';
    controller._scheduleLiveSearch();
    await vi.advanceTimersByTimeAsync(100);
    display.history.replaceState({}, null, '?query=猫');
    publish.mockClear();
    vi.useRealTimers();
    display.history.pushState({}, null, '?query=犬');
    const visited = new Promise((resolve) => {
        window.addEventListener('popstate', resolve, {once: true});
    });
    display.history.back();
    await visited;
    expect(display.history.hasNext()).toBe(true);
    vi.useFakeTimers();
    controller._queryInput.value = '鳥';
    controller._scheduleLiveSearch();
    await vi.advanceTimersByTimeAsync(100);
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({historyMode: 'new', params: {query: '鳥'}}));
});
