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
import {Display} from '../ext/js/display/display.js';
import {DisplayHistory} from '../ext/js/display/display-history.js';
import {createDomTest} from './fixtures/dom-test.js';

const test = createDomTest();

describe('Display lookup refresh', () => {
    test.for(['clear', 'unloaded'])('searchLast does not navigate a %s display', (type, {window}) => {
        const display = /** @type {Display} */ (/** @type {unknown} */ (Object.create(Display.prototype)));
        const setContent = vi.fn();
        Object.assign(display, {
            _contentType: type,
            _query: '',
            _fullQuery: '',
            _queryOffset: 0,
            _primaryReading: '',
            _lookup: true,
            _wildcardsEnabled: false,
            _queryParserVisibleOverride: null,
            _optionsContext: {depth: 0, url: window.location.href},
            _history: {state: null},
            getContentOrigin: () => ({tabId: 1, frameId: 2}),
            setContent,
        });
        display.searchLast(false);
        expect(setContent).not.toHaveBeenCalled();
    });

    test.for([
        {name: 'fresh lookup', lookup: true, evicted: false, expectedLookup: true},
        {name: 'explicit no-lookup preview', lookup: false, evicted: false, expectedLookup: false},
        {name: 'evicted scanner results', lookup: false, evicted: true, expectedLookup: true},
    ])('$name respects lookup intent after loading options', async ({lookup, evicted, expectedLookup}, {window}) => {
        window.document.body.innerHTML = `
            <div id="no-results" hidden></div>
            <div id="no-dictionaries" hidden></div>
        `;

        const display = /** @type {Display} */ (/** @type {unknown} */ (Object.create(Display.prototype)));
        const restoredEntry = /** @type {import('dictionary').TermDictionaryEntry} */ (/** @type {unknown} */ ({type: 'term', definitions: [{dictionary: 'Test'}]}));
        display._options = null;
        display._history = /** @type {import('../ext/js/display/display-history.js').DisplayHistory} */ (/** @type {unknown} */ ({state: {}, content: {}}));
        if (evicted) {
            const history = new DisplayHistory(true, false);
            history.replaceState({}, {dictionaryEntries: [restoredEntry]}, `${window.location.href}?query=名前&lookup=false`);
            history.pushState({}, {dictionaryEntries: []});
            history.pushState({}, {dictionaryEntries: []});
            history.back();
            history.back();
            expect(history.content?.dictionaryEntries).toBeUndefined();
            display._history = history;
        }
        const contentToken = /** @type {import('core').TokenObject} */ (/** @type {unknown} */ ('token'));
        display._setContentToken = contentToken;
        display._container = window.document.createElement('div');
        display._dictionaryEntryNodes = [];
        display._windowScroll = /** @type {import('../ext/js/dom/scroll-element.js').ScrollElement} */ (/** @type {unknown} */ ({stop() {}, to() {}}));
        display._contentManager = /** @type {import('../ext/js/display/display-content-manager.js').DisplayContentManager} */ (/** @type {unknown} */ ({executeMediaRequests: async () => {}}));
        display._elementOverflowController = /** @type {import('../ext/js/display/element-overflow-controller.js').ElementOverflowController} */ (/** @type {unknown} */ ({addElements() {}}));
        display._displayGenerator = /** @type {import('../ext/js/display/display-generator.js').DisplayGenerator} */ (/** @type {unknown} */ ({
            createTermEntry: () => {
                const entry = window.document.createElement('div');
                entry.textContent = 'Restored definition';
                return entry;
            },
        }));
        display._dictionaryInfo = [];
        display._resolveDictionaryCssMedia = vi.fn().mockResolvedValue(void 0);
        display._setQuery = vi.fn();
        display._setOptionsContextIfDifferent = vi.fn().mockResolvedValue(void 0);
        display.updateOptions = vi.fn().mockImplementation(async () => {
            display._options = /** @type {import('settings').ProfileOptions} */ (/** @type {unknown} */ ({dictionaries: [{enabled: true}]}));
        });
        display._findDictionaryEntries = vi.fn().mockResolvedValue({dictionaryEntries: evicted ? [restoredEntry] : []});
        display._replaceHistoryStateNoNavigate = vi.fn();
        display.getOptionsContext = /** @type {typeof display.getOptionsContext} */ (/** @type {unknown} */ (vi.fn(() => ({depth: 0}))));
        display.getContentOrigin = vi.fn(() => ({tabId: null, frameId: null}));
        display._updateNavigationAuto = vi.fn();
        display._setNoContentVisible = vi.fn();
        display._setNoDictionariesVisible = vi.fn();
        display._triggerContentUpdateStart = vi.fn();
        display._triggerContentUpdateComplete = vi.fn();
        display._triggerContentUpdateEntry = vi.fn();
        display._addEntryEventListeners = vi.fn();
        display._focusEntry = vi.fn();

        const urlSearchParams = new URLSearchParams({query: '名前', lookup: String(lookup)});
        await display._setContentTermsOrKanji('terms', urlSearchParams, contentToken);

        expect(display.updateOptions).toHaveBeenCalledOnce();
        expect(display._findDictionaryEntries).toHaveBeenCalledTimes(expectedLookup ? 1 : 0);
        expect(display._setNoDictionariesVisible).toHaveBeenCalledWith(false);
        expect(display._setNoContentVisible).toHaveBeenCalledWith(expectedLookup && !evicted);
        if (evicted) {
            expect(display._dictionaryEntries).toEqual([restoredEntry]);
            expect(display._container.textContent).toBe('Restored definition');
        }
    });

    test('searchLast preserves disabled lookup mode across refreshes', async ({window}) => {
        const display = /** @type {Display} */ (/** @type {unknown} */ (Object.create(Display.prototype)));
        display._contentType = 'terms';
        display._query = '暗記';
        display._fullQuery = '暗記';
        display._queryOffset = 0;
        display._primaryReading = '';
        display._lookup = false;
        display._wildcardsEnabled = false;
        display._optionsContext = {depth: 0, url: window.location.href};
        display._history = /** @type {import('../ext/js/display/display-history.js').DisplayHistory} */ (/** @type {unknown} */ ({state: null}));
        display.getContentOrigin = vi.fn(() => ({tabId: 1, frameId: 1}));
        const setContent = vi.fn();
        display.setContent = /** @type {typeof display.setContent} */ (/** @type {unknown} */ (setContent));

        display.searchLast(false);

        expect(display.setContent).toHaveBeenCalledOnce();
        expect(setContent.mock.calls[0][0].params.lookup).toBe('false');
        expect(setContent.mock.calls[0][0].params.wildcards).toBe('off');
    });

    test('searchLast preserves primary reading across refreshes', async ({window}) => {
        const display = /** @type {Display} */ (/** @type {unknown} */ (Object.create(Display.prototype)));
        display._contentType = 'terms';
        display._query = '自重';
        display._fullQuery = '自重';
        display._queryOffset = 0;
        display._primaryReading = 'じちょう';
        display._lookup = true;
        display._wildcardsEnabled = false;
        display._optionsContext = {depth: 0, url: window.location.href};
        display._history = /** @type {import('../ext/js/display/display-history.js').DisplayHistory} */ (/** @type {unknown} */ ({state: null}));
        display.getContentOrigin = vi.fn(() => ({tabId: 1, frameId: 1}));
        const setContent = vi.fn();
        display.setContent = /** @type {typeof display.setContent} */ (/** @type {unknown} */ (setContent));

        display.searchLast(false);

        expect(display.setContent).toHaveBeenCalledOnce();
        expect(setContent.mock.calls[0][0].params.primary_reading).toBe('じちょう');
    });
});
