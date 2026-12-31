/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2020-2022  Yomichan Authors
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

import {EventDispatcher} from '../core/event-dispatcher.js';
import {isObjectNotArray} from '../core/object-utilities.js';
import {generateId} from '../core/utilities.js';

const DISPLAY_HISTORY_MAX_ENTRIES = 32;
const DISPLAY_HISTORY_MAX_CONTENT_ENTRIES = 2;

/**
 * @augments EventDispatcher<import('display-history').Events>
 */
export class DisplayHistory extends EventDispatcher {
    /**
     * @param {boolean} clearable
     * @param {boolean} useBrowserHistory
     */
    constructor(clearable, useBrowserHistory) {
        super();
        /** @type {boolean} */
        this._clearable = clearable;
        /** @type {boolean} */
        this._useBrowserHistory = useBrowserHistory;
        /** @type {Map<string, import('display-history').Entry>} */
        this._historyMap = new Map();
        /** @type {number} */
        this._maxEntries = DISPLAY_HISTORY_MAX_ENTRIES;
        /** @type {number} */
        this._maxContentEntries = DISPLAY_HISTORY_MAX_CONTENT_ENTRIES;

        /** @type {unknown} */
        const historyState = history.state;
        const {id, state, dictionaryEntriesRestorable} = (
            isObjectNotArray(historyState) ?
            historyState :
            {id: null, state: null, dictionaryEntriesRestorable: false}
        );
        /** @type {?import('display-history').EntryState} */
        const stateObject = isObjectNotArray(state) ? state : null;
        /** @type {import('display-history').Entry} */
        this._current = this._createHistoryEntry(id, location.href, stateObject, dictionaryEntriesRestorable === true ? {dictionaryEntriesEvicted: true} : null, null);
        this._historyMap.set(this._current.id, this._current);
    }

    /** @type {string} */
    get currentId() {
        return this._current.id;
    }

    /** @type {?import('display-history').EntryState} */
    get state() {
        return this._current.state;
    }

    /** @type {?import('display-history').EntryContent} */
    get content() {
        return this._current.content;
    }

    /** @type {boolean} */
    get useBrowserHistory() {
        return this._useBrowserHistory;
    }

    set useBrowserHistory(value) {
        this._useBrowserHistory = value;
    }

    /** @type {boolean} */
    get clearable() { return this._clearable; }
    set clearable(value) { this._clearable = value; }

    /** */
    prepare() {
        window.addEventListener('popstate', this._onPopState.bind(this), false);
    }

    /**
     * @returns {boolean}
     */
    hasNext() {
        return this._current.next !== null;
    }

    /**
     * @returns {boolean}
     */
    hasPrevious() {
        return this._current.previous !== null;
    }

    /** Keep navigation and lookup intent, but discard results from the previous dictionaries. */
    invalidateDictionaryEntries() {
        this._pruneHistoryContent(0);
    }

    /** */
    clear() {
        if (!this._clearable) { return; }
        this._clear();
    }

    /**
     * @returns {boolean}
     */
    back() {
        return this._go(false);
    }

    /**
     * @returns {boolean}
     */
    forward() {
        return this._go(true);
    }

    /**
     * @param {?import('display-history').EntryState} state
     * @param {?import('display-history').EntryContent} content
     * @param {string} [url]
     */
    pushState(state, content, url) {
        if (typeof url === 'undefined') { url = location.href; }

        // Browser history can reject writes (for example, a rate limit or
        // unserializable state). Keep the forward branch until the write succeeds.
        const entry = this._createHistoryEntry(null, url, state, content, this._current);
        this._writeHistoryEntry(entry, !this._useBrowserHistory);

        // A new branch also discards browser forward history. Release the
        // corresponding cached results instead of retaining unreachable entries.
        let abandoned = this._current.next;
        this._current.next = null;
        while (abandoned !== null) {
            const next = abandoned.next;
            this._historyMap.delete(abandoned.id);
            abandoned.previous = null;
            abandoned.next = null;
            abandoned = next;
        }
        this._historyMap.set(entry.id, entry);
        this._current.next = entry;
        this._current = entry;
        this._pruneHistory();
        this._triggerStateChanged(true);
    }

    /**
     * @param {?import('display-history').EntryState} state
     * @param {?import('display-history').EntryContent} content
     * @param {string} [url]
     * @param {boolean} [clear] Clear navigable entries only once the browser accepts the replacement.
     */
    replaceState(state, content, url, clear = false) {
        if (typeof url === 'undefined') { url = location.href; }

        this._writeHistoryEntry({...this._current, url, state, content}, true);
        if (clear) { this.clear(); }
        this._current.url = url;
        this._current.state = state;
        this._current.content = content;
        this._pruneHistoryContent();
        this._triggerStateChanged(true);
    }

    /** */
    _onPopState() {
        this._updateStateFromHistory();
        this._triggerStateChanged(false);
    }

    /**
     * @param {boolean} forward
     * @returns {boolean}
     */
    _go(forward) {
        if (this._useBrowserHistory) {
            if (forward) {
                history.forward();
            } else {
                history.back();
            }
        } else {
            const target = forward ? this._current.next : this._current.previous;
            if (target === null) { return false; }
            this._writeHistoryEntry(target, true);
            this._current = target;
            this._triggerStateChanged(true);
        }

        return true;
    }

    /**
     * @param {boolean} synthetic
     */
    _triggerStateChanged(synthetic) {
        this.trigger('stateChanged', {synthetic});
    }

    /**
     * @param {import('display-history').Entry} entry
     * @param {boolean} replace
     */
    _writeHistoryEntry({id, state, content, url}, replace) {
        // Keep the recovery intent, never the potentially large result set, in
        // browser history. Reloads and fully pruned entries lose memory caches.
        const dictionaryEntriesRestorable = Array.isArray(content?.dictionaryEntries) || content?.dictionaryEntriesEvicted === true;
        if (replace) {
            history.replaceState({id, state, dictionaryEntriesRestorable}, '', url);
        } else {
            history.pushState({id, state, dictionaryEntriesRestorable}, '', url);
        }
    }

    /** */
    _updateStateFromHistory() {
        /** @type {unknown} */
        let state = history.state;
        let id = null;
        let dictionaryEntriesRestorable = false;
        if (isObjectNotArray(state)) {
            id = state.id;
            if (typeof id === 'string') {
                const entry = this._historyMap.get(id);
                if (typeof entry !== 'undefined') {
                    // Valid
                    this._current = entry;
                    return;
                }
            }
            // Partial state recovery
            dictionaryEntriesRestorable = state.dictionaryEntriesRestorable === true;
            state = state.state;
        } else {
            state = null;
        }

        // Fallback
        this._current.id = (typeof id === 'string' ? id : this._generateId());
        this._current.url = location.href;
        this._current.state = isObjectNotArray(state) ? state : null;
        this._current.content = dictionaryEntriesRestorable ? {dictionaryEntriesEvicted: true} : null;
        this._clear();
    }

    /**
     * @param {unknown} id
     * @param {string} url
     * @param {?import('display-history').EntryState} state
     * @param {?import('display-history').EntryContent} content
     * @param {?import('display-history').Entry} previous
     * @returns {import('display-history').Entry}
     */
    _createHistoryEntry(id, url, state, content, previous) {
        /** @type {import('display-history').Entry} */
        const entry = {
            id: typeof id === 'string' ? id : this._generateId(),
            url,
            next: null,
            previous,
            state,
            content,
        };
        return entry;
    }

    /**
     * @returns {string}
     */
    _generateId() {
        return generateId(16);
    }

    /** */
    _clear() {
        this._historyMap.clear();
        this._historyMap.set(this._current.id, this._current);
        this._current.next = null;
        this._current.previous = null;
    }

    /** */
    _pruneHistory() {
        let depth = 1;
        /** @type {import('display-history').Entry|null} */
        let entry = this._current;
        while (entry !== null) {
            if (depth >= this._maxEntries) {
                const dropHead = entry.previous;
                if (dropHead !== null) {
                    entry.previous = null;
                    /** @type {import('display-history').Entry|null} */
                    let node = dropHead;
                    while (node !== null) {
                        this._historyMap.delete(node.id);
                        /** @type {import('display-history').Entry|null} */
                        const previous = node.previous;
                        node.previous = null;
                        node.next = null;
                        node = previous;
                    }
                }
                break;
            }
            entry = entry.previous;
            ++depth;
        }
        this._pruneHistoryContent();
    }

    /** @param {number} [limit] */
    _pruneHistoryContent(limit = this._maxContentEntries) {
        // Replacing results after going back leaves forward entries reachable.
        // Share one result budget across both directions, favoring recent back
        // navigation and retaining recovery metadata for every evicted entry.
        let remaining = limit;
        for (const forward of [false, true]) {
            /** @type {import('display-history').Entry|null} */
            let entry = forward ? this._current.next : this._current;
            let depth = 0;
            while (entry !== null) {
                const {content} = entry;
                if (Array.isArray(content?.dictionaryEntries)) {
                    if (remaining > 0 && (forward || depth < limit)) {
                        --remaining;
                    } else {
                        entry.content = {...content, dictionaryEntries: void 0, dictionaryEntriesEvicted: true};
                        delete entry.content.dictionaryAvailability;
                    }
                }
                entry = forward ? entry.next : entry.previous;
                ++depth;
            }
        }
    }
}
