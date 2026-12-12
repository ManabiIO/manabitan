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
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import {afterEach, describe, expect, test, vi} from 'vitest';
import {DisplayHistory} from '../ext/js/display/display-history.js';

/**
 * @param {boolean} useBrowserHistory
 * @returns {{displayHistory: DisplayHistory, browserHistory: {state: unknown}}}
 */
function createHistory(useBrowserHistory) {
    const browserHistory = {state: /** @type {unknown} */ (null), replaceState: vi.fn(), pushState: vi.fn(), back: vi.fn(), forward: vi.fn()};
    vi.stubGlobal('history', browserHistory);
    vi.stubGlobal('location', {href: 'https://example.com/search'});
    const displayHistory = new DisplayHistory(true, useBrowserHistory);
    return {displayHistory, browserHistory};
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('display history branch ownership', () => {
    test.each([false, true])('a rejected history write leaves the forward branch intact (browser history: %s)', (useBrowserHistory) => {
        const {displayHistory, browserHistory} = createHistory(useBrowserHistory);
        const root = displayHistory._current;
        displayHistory.pushState({}, {dictionaryEntries: []});
        const next = displayHistory._current;
        if (useBrowserHistory) {
            browserHistory.state = {id: root.id, state: root.state};
            displayHistory._onPopState();
        } else {
            displayHistory.back();
        }
        const changed = vi.fn();
        displayHistory.on('stateChanged', changed);
        const write = useBrowserHistory ? history.pushState : history.replaceState;
        vi.mocked(write).mockImplementationOnce(() => { throw new Error('History write rejected'); });
        expect(() => displayHistory.pushState({}, {}, '?query=failed')).toThrow('History write rejected');
        expect(changed).not.toHaveBeenCalled();
        expect(displayHistory._current).toBe(root);
        expect(displayHistory._historyMap.size).toBe(2);
        expect(root.next).toBe(next);
        expect(next.previous).toBe(root);
        displayHistory.pushState({}, {}, '?query=retry');
        expect(changed).toHaveBeenCalledExactlyOnceWith({synthetic: true});
        expect(displayHistory._historyMap.has(next.id)).toBe(false);
    });

    test('failed replacements and popup navigation retain the last accepted URL, state and results', () => {
        const {displayHistory} = createHistory(false);
        const state = {focusEntry: 1};
        const content = {dictionaryEntries: []};
        displayHistory.pushState(state, content, '?query=accepted');
        const accepted = displayHistory._current;
        const changed = vi.fn();
        displayHistory.on('stateChanged', changed);
        vi.mocked(history.replaceState).mockImplementationOnce(() => { throw new Error('Replace failed'); })
            .mockImplementationOnce(() => { throw new Error('Back failed'); });
        expect(() => displayHistory.replaceState(null, null, '?query=rejected')).toThrow('Replace failed');
        expect(displayHistory.state).toBe(state);
        expect(displayHistory.content).toBe(content);
        expect(displayHistory._current.url).toBe('?query=accepted');
        expect(() => displayHistory.back()).toThrow('Back failed');
        expect(displayHistory._current).toBe(accepted);
        expect(changed).not.toHaveBeenCalled();
        expect(displayHistory.back()).toBe(true);
        expect(displayHistory.forward()).toBe(true);
        expect(displayHistory._current).toBe(accepted);
    });

    test('replacing older results shares the cache bound with reachable forward history', () => {
        const {displayHistory} = createHistory(false);
        for (let i = 0; i < 6; ++i) {
            displayHistory.pushState({}, {dictionaryEntries: [], animate: true}, `?query=${i}`);
        }
        const last = displayHistory._current;
        while (displayHistory.back()) {
            displayHistory.replaceState({}, {dictionaryEntries: [], animate: true});
            const cached = [...displayHistory._historyMap.values()].filter(({content}) => Array.isArray(content?.dictionaryEntries));
            expect(cached).toHaveLength(2);
        }
        expect(last.content).toEqual({dictionaryEntries: void 0, dictionaryEntriesEvicted: true, animate: true});
        while (displayHistory.forward()) { /* Traverse the retained branch. */ }
        expect(displayHistory._current).toBe(last);
        expect(displayHistory._historyMap.size).toBe(7);
    });

    test('uncached browser entries ignore non-object history state and preserve lookup recovery', () => {
        const {displayHistory, browserHistory} = createHistory(true);
        browserHistory.state = {id: 'restored', state: ['invalid'], dictionaryEntriesRestorable: true};
        displayHistory._onPopState();
        expect(displayHistory.state).toBeNull();
        expect(displayHistory.content).toEqual({dictionaryEntriesEvicted: true});
    });

    test.each([false, true])('new searches discard abandoned forward branches (browser history: %s)', (useBrowserHistory) => {
        const {displayHistory, browserHistory} = createHistory(useBrowserHistory);
        const root = displayHistory._current;
        displayHistory.pushState({}, {dictionaryEntries: []});
        const abandonedFirst = displayHistory._current;
        displayHistory.pushState({}, {dictionaryEntries: []});
        const abandonedLast = displayHistory._current;
        if (useBrowserHistory) {
            browserHistory.state = {id: root.id, state: root.state};
            displayHistory._onPopState();
        } else {
            expect(displayHistory.back()).toBe(true);
            expect(displayHistory.back()).toBe(true);
        }
        expect(displayHistory.hasNext()).toBe(true);
        displayHistory.pushState({}, {dictionaryEntries: []});
        expect(displayHistory._historyMap.size).toBe(2);
        expect(displayHistory._historyMap.has(abandonedFirst.id)).toBe(false);
        expect(displayHistory._historyMap.has(abandonedLast.id)).toBe(false);
        expect([abandonedFirst.previous, abandonedFirst.next, abandonedLast.previous, abandonedLast.next]).toEqual([null, null, null, null]);
        expect(displayHistory._current.previous).toBe(root);
        expect(root.next).toBe(displayHistory._current);
        expect(displayHistory.hasNext()).toBe(false);
    });

    test('repeated back-and-search keeps only reachable cached entries', () => {
        const {displayHistory} = createHistory(false);
        for (let i = 0; i < 200; ++i) {
            displayHistory.pushState({}, {dictionaryEntries: []});
            expect(displayHistory._historyMap.size).toBe(2);
            expect(displayHistory.back()).toBe(true);
        }
        displayHistory.pushState({}, {dictionaryEntries: []});
        expect(displayHistory._historyMap.size).toBe(2);
    });

    test('replace preserves forward navigation and new branches preserve back navigation', () => {
        const {displayHistory} = createHistory(false);
        const root = displayHistory._current;
        displayHistory.pushState({}, {dictionaryEntries: []});
        const middle = displayHistory._current;
        displayHistory.pushState({}, {dictionaryEntries: []});
        const last = displayHistory._current;
        displayHistory.back();
        displayHistory.replaceState({}, {dictionaryEntries: []});
        expect(displayHistory.forward()).toBe(true);
        expect(displayHistory._current).toBe(last);
        displayHistory.back();
        displayHistory.pushState({}, {dictionaryEntries: []});
        const replacement = displayHistory._current;
        expect(displayHistory.back()).toBe(true);
        expect(displayHistory._current).toBe(middle);
        expect(displayHistory.back()).toBe(true);
        expect(displayHistory._current).toBe(root);
        expect(displayHistory.forward()).toBe(true);
        expect(displayHistory.forward()).toBe(true);
        expect(displayHistory._current).toBe(replacement);
        expect(displayHistory.forward()).toBe(false);
    });

    test('long linear history remains bounded and clear severs all navigation', () => {
        const {displayHistory} = createHistory(false);
        for (let i = 0; i < 100; ++i) { displayHistory.pushState({}, {dictionaryEntries: []}); }
        expect(displayHistory._historyMap.size).toBe(32);
        displayHistory.clear();
        expect(displayHistory._historyMap.size).toBe(1);
        expect(displayHistory.hasNext()).toBe(false);
        expect(displayHistory.hasPrevious()).toBe(false);
    });
});
