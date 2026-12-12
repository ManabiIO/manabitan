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
