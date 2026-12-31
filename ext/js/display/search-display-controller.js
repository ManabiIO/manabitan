/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2016-2022  Yomichan Authors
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

import {ClipboardMonitor} from '../comm/clipboard-monitor.js';
import {createApiMap, invokeApiMapHandler} from '../core/api-map.js';
import {EventListenerCollection} from '../core/event-listener-collection.js';
import {ExtensionError} from '../core/extension-error.js';
import {log} from '../core/log.js';
import {readCodePointsForward} from '../data/string-util.js';
import {querySelectorNotNull} from '../dom/query-selector.js';
import {isComposing} from '../language/ime-utilities.js';
import {convertToKana, convertToKanaIME} from '../language/ja/japanese-wanakana.js';
import {isWithinSearchLengthLimit} from '../search/japanese-search.js';

/**
 * @param {Record<string, unknown>} patch
 */
function updateSearchDebugState(patch) {
    const previous = /** @type {unknown} */ (Reflect.get(globalThis, '__manabitanSearchDebug'));
    const state = typeof previous === 'object' && previous !== null ? previous : {};
    Reflect.set(globalThis, '__manabitanSearchDebug', {
        ...state,
        ...patch,
        updatedAt: Date.now(),
    });
}

export class SearchDisplayController {
    /**
     * @param {import('./display.js').Display} display
     * @param {import('./display-audio.js').DisplayAudio} displayAudio
     * @param {import('./search-persistent-state-controller.js').SearchPersistentStateController} searchPersistentStateController
     */
    constructor(display, displayAudio, searchPersistentStateController) {
        /** @type {import('./display.js').Display} */
        this._display = display;
        /** @type {import('./display-audio.js').DisplayAudio} */
        this._displayAudio = displayAudio;
        /** @type {import('./search-persistent-state-controller.js').SearchPersistentStateController} */
        this._searchPersistentStateController = searchPersistentStateController;
        /** @type {HTMLButtonElement} */
        this._searchButton = querySelectorNotNull(document, '#search-button');
        /** @type {HTMLButtonElement} */
        this._clearButton = querySelectorNotNull(document, '#clear-button');
        /** @type {HTMLButtonElement} */
        this._searchBackButton = querySelectorNotNull(document, '#search-back-button');
        /** @type {HTMLTextAreaElement} */
        this._queryInput = querySelectorNotNull(document, '#search-textbox');
        /** @type {HTMLElement} */
        this._introElement = querySelectorNotNull(document, '#intro');
        /** @type {HTMLInputElement} */
        this._clipboardMonitorEnableCheckbox = querySelectorNotNull(document, '#clipboard-monitor-enable');
        /** @type {HTMLInputElement} */
        this._wanakanaEnableCheckbox = querySelectorNotNull(document, '#wanakana-enable');
        /** @type {HTMLInputElement} */
        this._stickyHeaderEnableCheckbox = querySelectorNotNull(document, '#sticky-header-enable');
        /** @type {HTMLElement} */
        this._profileSelectContainer = querySelectorNotNull(document, '#search-option-profile-select');
        /** @type {HTMLSelectElement} */
        this._profileSelect = querySelectorNotNull(document, '#profile-select');
        /** @type {HTMLElement} */
        this._wanakanaSearchOption = querySelectorNotNull(document, '#search-option-wanakana');
        /** @type {EventListenerCollection} */
        this._queryInputEvents = new EventListenerCollection();
        /** @type {boolean} */
        this._queryInputEventsSetup = false;
        /** @type {boolean} */
        this._wanakanaEnabled = false;
        /** @type {Record<'enableWanakana'|'stickySearchHeader', number>} */
        this._searchSettingUpdateGenerations = {enableWanakana: 0, stickySearchHeader: 0};
        /** @type {boolean} */
        this._introVisible = true;
        /** @type {?import('core').Timeout} */
        this._introAnimationTimer = null;
        /** @type {boolean} */
        this._clipboardMonitorEnabled = false;
        /** @type {number} */
        this._clipboardMonitorEnableGeneration = 0;
        /** @type {?string} */
        this._clipboardMonitorProfileId = null;
        /** @type {boolean} */
        this._clipboardMonitorOptionsValue = false;
        /** @type {ClipboardMonitor} */
        this._clipboardMonitor = new ClipboardMonitor({
            getText: this._display.application.api.clipboardGet.bind(this._display.application.api),
        });
        /** @type {import('application').ApiMap} */
        this._apiMap = createApiMap([
            ['searchDisplayControllerGetMode', this._onMessageGetMode.bind(this)],
            ['searchDisplayControllerSetMode', this._onMessageSetMode.bind(this)],
            ['searchDisplayControllerUpdateSearchQuery', this._onExternalSearchUpdate.bind(this)],
        ]);
        /** @type {number} */
        this._profileSelectRefreshGeneration = 0;
        /** @type {import('settings').Profile[]} */
        this._profileSelectProfiles = [];
        /** @type {number} */
        this._profileSelectWriteGeneration = 0;
        /** @type {Promise<void>} */
        this._profileSelectWriteTail = Promise.resolve();
        /** @type {number} */
        this._searchRequestSequence = 0;
        /** @type {number} */
        this._clipboardUpdateSequence = 0;
        /** @type {number} */
        this._contentUpdateSequence = 0;
        /** @type {boolean} */
        this._hasContentUpdate = false;
        /** @type {string} */
        this._contentUpdateQuery = '';
        /** @type {ReturnType<typeof setTimeout>|null} */
        this._liveSearchTimer = null;
        /** @type {?string} */
        this._liveSearchEntryId = null;
        /** @type {boolean} */
        this._searchDraftPending = false;
        /** @type {?object} */
        this._refreshRequest = null;
        /** @type {boolean} */
        this._composing = false;
    }

    /** */
    async prepare() {
        await this._display.updateOptions();
        updateSearchDebugState({
            controllerPrepared: false,
            prepareStarted: true,
        });
        window.addEventListener('manabitan-e2e-trigger-search', (event) => {
            const value = event instanceof CustomEvent ? /** @type {unknown} */ (event.detail) : null;
            const detail = /** @type {Record<string, unknown>} */ (typeof value === 'object' && value !== null ? value : {});
            const query = typeof detail.query === 'string' ? detail.query : '';
            const animate = Boolean(detail.animate ?? true);
            const historyMode = detail.historyMode === 'clear' || detail.historyMode === 'overwrite' ? detail.historyMode : 'new';
            const lookup = Boolean(detail.lookup ?? true);
            const flags = Array.isArray(detail.flags) ? detail.flags.filter((flag) => flag === 'clipboard') : null;
            updateSearchDebugState({
                debugEventTriggerSearch: {
                    query,
                    animate,
                    historyMode,
                    lookup,
                },
            });
            this._queryInput.value = query;
            this._updateSearchHeight(true);
            this._search(animate, historyMode, lookup, flags);
        });
        Reflect.set(globalThis, '__manabitanSearchDebugApi', {
            /**
             * @param {string} query
             * @param {{animate?: boolean, historyMode?: import('display').HistoryMode, lookup?: boolean, flags?: string[]|null}} [details]
             * @returns {{ok: boolean, query?: string, sequence?: number, error?: string}}
             */
            triggerSearch: (query, {animate = true, historyMode = 'new', lookup = true, flags = null} = {}) => {
                try {
                    updateSearchDebugState({
                        debugApiTriggerSearch: {
                            query: String(query ?? ''),
                            animate: Boolean(animate),
                            historyMode,
                            lookup: Boolean(lookup),
                        },
                    });
                    this._queryInput.value = String(query ?? '');
                    this._updateSearchHeight(true);
                    this._search(Boolean(animate), historyMode, Boolean(lookup), Array.isArray(flags) ? /** @type {'clipboard'[]|null} */ (/** @type {unknown} */ (flags)) : null);
                    return {
                        ok: true,
                        query: this._queryInput.value,
                        sequence: this._searchRequestSequence,
                    };
                } catch (error) {
                    updateSearchDebugState({
                        debugApiTriggerSearchError: error instanceof Error ? error.message : String(error),
                    });
                    return {
                        ok: false,
                        error: error instanceof Error ? error.message : String(error),
                    };
                }
            },
        });

        this._searchPersistentStateController.on('modeChange', this._onModeChange.bind(this));

        chrome.runtime.onMessage.addListener(this._onMessage.bind(this));
        this._display.application.on('optionsUpdated', this._onOptionsUpdated.bind(this));
        this._display.application.on('databaseUpdated', this._onDatabaseUpdated.bind(this));

        this._display.on('optionsUpdated', this._onDisplayOptionsUpdated.bind(this));
        this._display.on('contentUpdateStart', this._onContentUpdateStart.bind(this));
        this._display.on('contentUpdateComplete', this._onContentUpdateComplete.bind(this));

        this._display.hotkeyHandler.registerActions([
            ['focusSearchBox', this._onActionFocusSearchBox.bind(this)],
        ]);

        this._updateClipboardMonitorEnabled();

        this._displayAudio.autoPlayAudioDelay = 0;
        this._display.queryParserVisible = true;
        this._display.setHistorySettings({useBrowserHistory: true});

        this._searchButton.addEventListener('click', this._onSearch.bind(this), false);
        this._clearButton.addEventListener('click', this._onClear.bind(this), false);
        this._queryInput.addEventListener('compositionstart', () => {
            ++this._clipboardUpdateSequence;
            this._composing = true;
            this._cancelLiveSearch();
            this._display.invalidateSearchDraft();
        });
        this._queryInput.addEventListener('compositionend', () => {
            this._composing = false;
            this._scheduleLiveSearch();
        });
        window.addEventListener('pagehide', this._onHistoryNavigation.bind(this));
        // Browser navigation starts before Display finishes the new lookup.
        // Retire the previous draft before it can overwrite the visited entry.
        window.addEventListener('popstate', this._onHistoryNavigation.bind(this), true);

        this._searchBackButton.addEventListener('click', this._onSearchBackButtonClick.bind(this), false);
        this._wanakanaEnableCheckbox.addEventListener('change', this._onWanakanaEnableChange.bind(this));
        window.addEventListener('copy', this._onCopy.bind(this));
        window.addEventListener('paste', this._onPaste.bind(this));
        this._clipboardMonitor.on('change', this._onClipboardMonitorChange.bind(this));
        this._clipboardMonitorEnableCheckbox.addEventListener('change', this._onClipboardMonitorEnableChange.bind(this));
        this._stickyHeaderEnableCheckbox.addEventListener('change', this._onStickyHeaderEnableChange.bind(this));
        this._display.hotkeyHandler.on('keydownNonHotkey', this._onKeyDown.bind(this));

        this._profileSelect.addEventListener('change', this._onProfileSelectChangeEvent.bind(this), false);

        const displayOptions = this._display.getOptions();
        if (displayOptions !== null) {
            await this._onDisplayOptionsUpdated({options: displayOptions});
        }
        updateSearchDebugState({
            controllerPrepared: true,
            prepareCompleted: true,
            mode: this._searchPersistentStateController.mode,
        });
    }

    /**
     * @param {import('display').SearchMode} mode
     */
    setMode(mode) {
        this._searchPersistentStateController.mode = mode;
    }

    // Actions

    /** */
    _onActionFocusSearchBox() {
        if (this._queryInput === null) { return; }
        this._queryInput.focus();
        this._queryInput.select();
    }

    // Messages

    /** @type {import('application').ApiHandler<'searchDisplayControllerSetMode'>} */
    _onMessageSetMode({mode}) {
        this.setMode(mode);
    }

    /** @type {import('application').ApiHandler<'searchDisplayControllerGetMode'>} */
    _onMessageGetMode() {
        return this._searchPersistentStateController.mode;
    }

    // Private

    /** @type {import('extension').ChromeRuntimeOnMessageCallback<import('application').ApiMessageAny>} */
    _onMessage({action, params}, _sender, callback) {
        return invokeApiMapHandler(this._apiMap, action, params, [], callback);
    }

    /**
     * @param {KeyboardEvent} e
     */
    _onKeyDown(e) {
        const activeElement = document.activeElement;

        const isInputField = this._isElementInput(activeElement);
        const isAllowedKey = e.key.length === 1 || e.key === 'Backspace';
        const isModifierKey = e.ctrlKey || e.metaKey || e.altKey;
        const isSpaceKey = e.key === ' ';
        const isCtrlBackspace = e.ctrlKey && e.key === 'Backspace';

        if (!isInputField && (!isModifierKey || isCtrlBackspace) && isAllowedKey && !isSpaceKey) {
            this._queryInput.focus({preventScroll: true});
        }

        if (e.ctrlKey && e.key === 'u') {
            this._onClear(e);
        }
    }

    /** */
    _onOptionsUpdated() {
        void this._refreshAfterOptionsUpdate();
    }

    /**
     * @returns {Promise<void>}
     */
    async _refreshAfterOptionsUpdate() {
        // Display refreshes the empty page itself. A second request here would
        // supersede the one responsible for updating the dictionary warning.
        const contentType = this._display.contentType;
        if (contentType === 'clear' || contentType === 'unloaded') { return; }
        const request = this._refreshRequest = {};
        const contentToken = this._display.contentToken;
        try {
            await this._display.updateOptions();
            // Never replay an old lookup after navigation, a new draft, or a
            // newer refresh. Long drafts may be waiting for explicit submit.
            if (this._refreshRequest !== request || this._searchDraftPending || this._composing) { return; }
            if (this._display.contentToken !== contentToken) { return; }
            const currentType = this._display.contentType;
            if (currentType === 'terms' || currentType === 'kanji') {
                // A refresh can supersede navigation before the destination
                // has ever populated the input. Preserve drafts only for an
                // already displayed query or one submitted from this input.
                const query = this._display.query;
                this._display.searchLast(false, query === this._contentUpdateQuery || query === this._queryInput.value);
            }
        } catch (error) {
            if (!this._display.application.webExtension.unloaded) {
                log.error(error);
            }
        }
    }

    /**
     * @param {import('application').EventArgument<'databaseUpdated'>} details
     */
    _onDatabaseUpdated({type}) {
        if (type !== 'dictionary') { return; }
        void this._refreshAfterDictionaryDatabaseUpdate();
    }

    /**
     * @returns {Promise<void>}
     */
    _refreshAfterDictionaryDatabaseUpdate() {
        return this._refreshAfterOptionsUpdate();
    }

    /**
     * @param {import('display').EventArgument<'optionsUpdated'>} details
     */
    async _onDisplayOptionsUpdated({options}) {
        const profileId = this._display.getOptionsProfileId();
        const monitorEnabled = options.clipboard.enableSearchPageMonitor;
        if (profileId !== this._clipboardMonitorProfileId || monitorEnabled !== this._clipboardMonitorOptionsValue) {
            this._invalidateClipboardUpdates();
            this._clipboardMonitorProfileId = profileId;
            this._clipboardMonitorOptionsValue = monitorEnabled;
            this._clipboardMonitorEnabled = monitorEnabled;
            this._updateClipboardMonitorEnabled();
        }
        this._updateSearchSettings(options);
        this._queryInput.lang = options.general.language;
        await this._updateProfileSelect();
    }

    /**
     * @param {import('settings').ProfileOptions} options
     */
    _updateSearchSettings(options) {
        // A refreshed options snapshot now owns both visible controls.
        ++this._searchSettingUpdateGenerations.enableWanakana;
        ++this._searchSettingUpdateGenerations.stickySearchHeader;
        const {language, enableWanakana, stickySearchHeader} = options.general;
        const wanakanaEnabled = language === 'ja' && enableWanakana;
        this._wanakanaEnableCheckbox.checked = wanakanaEnabled;
        this._wanakanaSearchOption.style.display = language === 'ja' ? '' : 'none';
        this._setWanakanaEnabled(wanakanaEnabled);
        this._setStickyHeaderEnabled(stickySearchHeader);
    }

    /**
     * @param {import('display').EventArgument<'contentUpdateStart'>} details
     */
    _onContentUpdateStart({type, query, preserveSearchInput = false}) {
        // A fresh Search page can publish its initial clear state after the
        // textarea is already interactive. Preserve text typed before the first
        // submitted search; later clear/history events retain normal syncing.
        if (type === 'clear' && !this._hasContentUpdate && this._searchRequestSequence === 0 && this._queryInput.value.length > 0) {
            preserveSearchInput = true;
        }
        this._hasContentUpdate = true;
        if (!preserveSearchInput) {
            ++this._clipboardUpdateSequence;
            this._cancelLiveSearch();
        }
        this._contentUpdateSequence = this._searchRequestSequence;
        this._contentUpdateQuery = typeof query === 'string' ? query : '';
        updateSearchDebugState({
            lastContentUpdateStart: {
                type,
                query: this._contentUpdateQuery,
                sequence: this._contentUpdateSequence,
            },
        });
        let animate = false;
        let valid = false;
        let showBackButton = false;
        switch (type) {
            case 'terms':
            case 'kanji':
                {
                    const {content, state} = this._display.history;
                    animate = (typeof content === 'object' && content !== null && content.animate === true);
                    showBackButton = (typeof state === 'object' && state !== null && state.cause === 'queryParser');
                    valid = (typeof query === 'string' && query.length > 0);
                    if (!preserveSearchInput) { this._display.blurElement(this._queryInput); }
                }
                break;
            case 'clear':
                valid = false;
                animate = true;
                query = '';
                break;
        }

        if (typeof query !== 'string') { query = ''; }

        this._searchBackButton.hidden = !showBackButton;

        if (!preserveSearchInput && this._queryInput.value !== query) {
            this._queryInput.value = this._display.wildcardsEnabled ? query.trimEnd() : query;
            this._updateSearchHeight(true);
        }
        this._setIntroVisible(!valid, animate);
    }

    /**
     * @param {import('display').EventArgument<'contentUpdateComplete'>} details
     */
    _onContentUpdateComplete({type}) {
        updateSearchDebugState({
            lastContentUpdateComplete: {
                type,
                query: this._contentUpdateQuery,
                sequence: this._contentUpdateSequence,
            },
        });
    }

    /**
     * @param {InputEvent} e
     */
    _onSearchInput(e) {
        ++this._clipboardUpdateSequence;
        this._updateSearchHeight(true);

        const element = /** @type {HTMLTextAreaElement} */ (e.currentTarget);
        if (this._wanakanaEnabled) {
            this._searchTextKanaConversion(element, e);
        }
        if (e.isComposing || this._composing) { return; }
        this._scheduleLiveSearch();
    }

    /** */
    _cancelLiveSearch() {
        if (this._liveSearchTimer !== null) { clearTimeout(this._liveSearchTimer); }
        this._liveSearchTimer = null;
        this._searchDraftPending = false;
    }

    /** */
    _scheduleLiveSearch() {
        this._cancelLiveSearch();
        this._searchDraftPending = true;
        this._display.invalidateSearchDraft();
        // Keep the established explicit-submit path for pasted blocks of text.
        if (!isWithinSearchLengthLimit(this._queryInput.value)) { return; }
        this._liveSearchTimer = setTimeout(() => {
            this._liveSearchTimer = null;
            this._search(false, 'overwrite', !!this._queryInput.value.trim(), null, true);
        }, 100);
    }

    /**
     * @param {HTMLTextAreaElement} element
     * @param {InputEvent} event
     */
    _searchTextKanaConversion(element, event) {
        const platform = document.documentElement.dataset.platform ?? 'unknown';
        const browser = document.documentElement.dataset.browser ?? 'unknown';
        if (isComposing(event, platform, browser)) { return; }
        const {kanaString, newSelectionStart} = convertToKanaIME(element.value, element.selectionStart);
        element.value = kanaString;
        element.setSelectionRange(newSelectionStart, newSelectionStart);
    }

    /**
     * @param {KeyboardEvent} e
     */
    _onSearchKeydown(e) {
        // Keycode 229 is a special value for events processed by the IME.
        // https://developer.mozilla.org/en-US/docs/Web/API/Element/keydown_event#keydown_events_with_ime
        if (e.isComposing || this._composing || e.keyCode === 229) { return; }
        const {code, key} = e;
        if (!((code === 'Enter' || key === 'Enter' || code === 'NumpadEnter') && !e.shiftKey)) { return; }

        // Search
        const element = /** @type {HTMLElement} */ (e.currentTarget);
        e.preventDefault();
        e.stopImmediatePropagation();
        this._display.blurElement(element);
        this._submitSearch();
    }

    /**
     * @param {MouseEvent} e
     */
    _onSearch(e) {
        e.preventDefault();
        updateSearchDebugState({
            lastSearchTrigger: 'button',
            lastSearchTriggerAt: Date.now(),
        });
        this._submitSearch();
    }

    /** */
    _submitSearch() {
        // Commit a live preview in place. Independent navigations such as
        // pasting on the page still create their own history entry.
        const preview = this._isCurrentLiveSearch();
        this._search(true, preview ? 'overwrite' : 'new', true, null);
    }

    /**
     * @param {Event} e
     */
    _onClear(e) {
        e.preventDefault();
        this._queryInput.value = '';
        this._queryInput.focus();
        this._updateSearchHeight(true);
        this._cancelLiveSearch();
        this._display.invalidateSearchDraft();
        this._search(false, 'overwrite', false, null, true);
    }

    /** */
    _onSearchBackButtonClick() {
        this._onHistoryNavigation();
        this._display.history.back();
    }

    /** @returns {boolean} */
    _isCurrentLiveSearch() {
        return this._liveSearchEntryId !== null && this._liveSearchEntryId === this._display.history.currentId;
    }

    /** */
    _onHistoryNavigation() {
        this._liveSearchEntryId = null;
        this._hasContentUpdate = true;
        ++this._clipboardUpdateSequence;
        this._refreshRequest = null;
        this._cancelLiveSearch();
    }

    /** */
    _onCopy() {
        if (!this._clipboardMonitorEnabled || !this._canEnableClipboardMonitor() || !document.hasFocus()) { return; }
        // Start a fresh polling generation. Its silent first read supersedes
        // in-flight polls and earlier copies, even when reads settle out of order.
        ++this._clipboardUpdateSequence;
        this._clipboardMonitor.start();
    }

    /**
     * @param {ClipboardEvent} e
     */
    _onPaste(e) {
        // Keep native paste working in inputs and editable result content.
        if (e.defaultPrevented || (e.target instanceof Element && this._isElementInput(e.target))) { return; }
        const text = e.clipboardData?.getData('text');
        if (!text) { return; }
        e.stopPropagation();
        e.preventDefault();
        if (this._queryInput.value !== text) {
            this._queryInput.value = text;
            this._updateSearchHeight(true);
            this._search(true, 'new', true, null);
        }
    }

    /** @type {import('application').ApiHandler<'searchDisplayControllerUpdateSearchQuery'>} */
    _onExternalSearchUpdate({text, animate}) {
        updateSearchDebugState({
            lastExternalSearchUpdate: {
                text,
                animate,
            },
        });
        void this._updateSearchFromClipboard(text, animate, false).catch((error) => { log.error(error); });
    }

    /**
     * @param {import('clipboard-monitor').Events['change']} event
     */
    _onClipboardMonitorChange({text}) {
        void this._updateSearchFromClipboard(text, true, true).catch((error) => { log.error(error); });
    }

    /**
     * @param {string} text
     * @param {boolean} animate
     * @param {boolean} checkText
     */
    async _updateSearchFromClipboard(text, animate, checkText) {
        const generation = ++this._clipboardUpdateSequence;
        const searchSequence = this._searchRequestSequence;
        const currentQuery = this._queryInput.value;
        let options = this._display.getOptions();
        if (options === null) { return; }
        if (checkText) {
            const {language} = options.general;
            if (!await this._display.application.api.isTextLookupWorthy(text, language)) { return; }
            options = this._display.getOptions();
            if (options === null || options.general.language !== language) { return; }
        }
        // Validation crosses an async boundary: a newer clipboard event, user
        // edit, search, or disabled monitor must retire this older candidate.
        if (generation !== this._clipboardUpdateSequence || searchSequence !== this._searchRequestSequence ||
        currentQuery !== this._queryInput.value || this._composing || (checkText && !this._clipboardMonitorEnabled)) { return; }
        const {clipboard: {autoSearchContent, maximumSearchLength}} = options;
        if (text.length > maximumSearchLength) {
            text = readCodePointsForward(text, 0, maximumSearchLength);
        }
        this._queryInput.value = text;
        this._updateSearchHeight(true);
        this._search(animate, 'clear', autoSearchContent, ['clipboard']);
    }

    /**
     * @param {Event} e
     */
    _onWanakanaEnableChange(e) {
        const element = /** @type {HTMLInputElement} */ (e.target);
        void this._setSearchSetting('enableWanakana', element.checked).catch((error) => {
            if (!this._display.application.webExtension.unloaded) { log.error(error); }
        });
    }

    /**
     * @param {Event} e
     */
    _onClipboardMonitorEnableChange(e) {
        const element = /** @type {HTMLInputElement} */ (e.target);
        const enabled = element.checked;
        void this._setClipboardMonitorEnabled(enabled).catch((error) => {
            if (!this._display.application.webExtension.unloaded) { log.error(error); }
        });
    }

    /**
     * @param {Event} e
     */
    _onStickyHeaderEnableChange(e) {
        const element = /** @type {HTMLInputElement} */ (e.target);
        void this._setSearchSetting('stickySearchHeader', element.checked).catch((error) => {
            if (!this._display.application.webExtension.unloaded) { log.error(error); }
        });
    }

    /**
     * @param {'enableWanakana'|'stickySearchHeader'} setting
     * @param {boolean} value
     */
    async _setSearchSetting(setting, value) {
        const generation = ++this._searchSettingUpdateGenerations[setting];
        const profileId = this._display.getOptionsProfileId();
        const optionsContext = this._display.getOptionsContext();
        const isCurrent = () => (
            generation === this._searchSettingUpdateGenerations[setting] &&
            profileId === this._display.getOptionsProfileId() &&
            optionsContext === this._display.getOptionsContext()
        );
        try {
            if (profileId === null) { throw new Error('Search profile identity is unavailable'); }
            this._applySearchSetting(setting, value);
            /** @type {import('settings-modifications').ScopedModificationSet} */
            const modification = {
                action: 'set',
                path: 'general.' + setting,
                value,
                scope: 'profile',
                profileId,
                optionsContext: structuredClone(optionsContext),
            };
            const results = await this._display.application.api.modifySettings([modification], 'search');
            if (!Array.isArray(results) || results.length !== 1 || results[0] === null || typeof results[0] !== 'object') {
                throw new Error('Search setting update returned an invalid result');
            }
            if (results[0].error) { throw ExtensionError.deserialize(results[0].error); }
            if (results[0].result !== value) { throw new Error('Search setting update was not acknowledged'); }
        } catch (error) {
            if (isCurrent()) {
                const options = await this._getSearchProfileOptions(profileId);
                if (isCurrent() && options !== null) {
                    const previousValue = setting === 'enableWanakana' ?
                        options.general.language === 'ja' && options.general.enableWanakana :
                        options.general.stickySearchHeader;
                    this._applySearchSetting(setting, previousValue);
                }
            }
            throw error;
        }
    }

    /**
     * @param {?string} profileId
     * @returns {Promise<?import('settings').ProfileOptions>}
     */
    async _getSearchProfileOptions(profileId) {
        let options = this._display.getOptions();
        if (profileId !== null) {
            try {
                // The index is only a hint; stable identity owns this read.
                const snapshot = await this._display.application.api.optionsGetProfile({index: 0, profileId});
                if (snapshot.profileId === profileId) { options = snapshot.options; }
            } catch {
                // Preserve the original save error and last displayed snapshot.
            }
        }
        return options;
    }

    /**
     * @param {'enableWanakana'|'stickySearchHeader'} setting
     * @param {boolean} value
     */
    _applySearchSetting(setting, value) {
        if (setting === 'enableWanakana') {
            this._setWanakanaEnabled(value);
        } else {
            this._setStickyHeaderEnabled(value);
        }
    }

    /**
     * @param {boolean} stickySearchHeaderEnabled
     */
    _setStickyHeaderEnabled(stickySearchHeaderEnabled) {
        this._stickyHeaderEnableCheckbox.checked = stickySearchHeaderEnabled;
    }

    /** */
    _onModeChange() {
        this._invalidateClipboardUpdates();
        this._updateClipboardMonitorEnabled();
    }

    /**
     * @param {Event} event
     */
    _onProfileSelectChangeEvent(event) {
        void this._onProfileSelectChange(event).catch((error) => {
            log.error(error);
        });
    }

    /**
     * @param {Event} event
     */
    async _onProfileSelectChange(event) {
        const node = /** @type {HTMLSelectElement} */ (event.currentTarget);
        const value = Number(node.value);
        if (!Number.isSafeInteger(value) || value < 0 || value >= this._profileSelectProfiles.length) { return; }
        this._invalidateClipboardUpdates();
        this._updateClipboardMonitorEnabled();
        const selectedProfile = this._profileSelectProfiles[value];
        const selectedId = selectedProfile?.id;
        const selectedSnapshot = typeof selectedProfile === 'undefined' ? null : JSON.stringify(selectedProfile);
        const generation = ++this._profileSelectWriteGeneration;
        // Writes must finish in the user's order; obsolete queued selections
        // should not write after a newer choice or restore stale UI on error.
        const operation = this._profileSelectWriteTail.then(async () => {
            if (generation !== this._profileSelectWriteGeneration) { return; }
            const {profiles} = await this._display.application.api.optionsGetFull();
            if (generation !== this._profileSelectWriteGeneration) { return; }
            const matchingIndices = profiles.flatMap((profile, index) => {
                const matches = typeof selectedId === 'string' && selectedId.length > 0 ?
                    profile.id === selectedId :
                    selectedSnapshot !== null && JSON.stringify(profile) === selectedSnapshot;
                return matches ? [index] : [];
            });
            if (matchingIndices.length !== 1) {
                throw new RangeError('Selected search profile is no longer available');
            }
            const index = matchingIndices[0];
            await this._setDefaultProfileIndex(index, profiles[index].id);
        });
        this._profileSelectWriteTail = operation.catch(() => {});
        try {
            await operation;
        } catch (error) {
            if (generation === this._profileSelectWriteGeneration) { await this._updateProfileSelect(); }
            throw error;
        }
    }

    /**
     * @param {number} value
     * @param {string} [profileId]
     */
    async _setDefaultProfileIndex(value, profileId) {
        // Resolve stable identity again inside the backend mutation queue: a
        // settings page can reorder or delete profiles after the options read.
        /** @type {import('settings-modifications').ScopedModificationSet|import('settings-modifications').ScopedModificationSetDefaultProfile} */
        let modification = {
            action: 'set',
            path: 'profileCurrent',
            value,
            scope: 'global',
            optionsContext: null,
        };
        if (typeof profileId === 'string' && profileId.length > 0) {
            modification = {action: 'setDefaultProfile', profileId, scope: 'global', optionsContext: null};
        }
        const results = await this._display.application.api.modifySettings([modification], 'search');
        if (!Array.isArray(results) || results.length !== 1 || results[0] === null || typeof results[0] !== 'object') {
            throw new Error('Search profile update returned an invalid result');
        }
        if (results[0].error) { throw ExtensionError.deserialize(results[0].error); }
    }

    /**
     * @param {boolean} enabled
     */
    _setWanakanaEnabled(enabled) {
        this._wanakanaEnableCheckbox.checked = enabled;
        if (this._queryInputEventsSetup && this._wanakanaEnabled === enabled) { return; }

        const input = this._queryInput;
        this._queryInputEvents.removeAllEventListeners();
        this._queryInputEvents.addEventListener(input, 'keydown', this._onSearchKeydown.bind(this), false);

        this._wanakanaEnabled = enabled;

        this._queryInputEvents.addEventListener(input, 'input', this._onSearchInput.bind(this), false);
        this._queryInputEventsSetup = true;
    }

    /**
     * @param {boolean} visible
     * @param {boolean} animate
     */
    _setIntroVisible(visible, animate) {
        if (this._introVisible === visible) {
            return;
        }

        this._introVisible = visible;

        if (this._introElement === null) {
            return;
        }

        if (this._introAnimationTimer !== null) {
            clearTimeout(this._introAnimationTimer);
            this._introAnimationTimer = null;
        }

        if (visible) {
            this._showIntro(animate);
        } else {
            this._hideIntro(animate);
        }
    }

    /**
     * @param {boolean} animate
     */
    _showIntro(animate) {
        if (animate) {
            const duration = 0.4;
            this._introElement.style.transition = '';
            this._introElement.style.height = '';
            const size = this._introElement.getBoundingClientRect();
            this._introElement.style.height = '0px';
            this._introElement.style.transition = `height ${duration}s ease-in-out 0s`;
            window.getComputedStyle(this._introElement).getPropertyValue('height'); // Commits height so next line can start animation
            this._introElement.style.height = `${size.height}px`;
            this._introAnimationTimer = setTimeout(() => {
                this._introElement.style.height = '';
                this._introAnimationTimer = null;
            }, duration * 1000);
        } else {
            this._introElement.style.transition = '';
            this._introElement.style.height = '';
        }
    }

    /**
     * @param {boolean} animate
     */
    _hideIntro(animate) {
        if (animate) {
            const duration = 0.4;
            const size = this._introElement.getBoundingClientRect();
            this._introElement.style.height = `${size.height}px`;
            this._introElement.style.transition = `height ${duration}s ease-in-out 0s`;
            window.getComputedStyle(this._introElement).getPropertyValue('height'); // Commits height so next line can start animation
        } else {
            this._introElement.style.transition = '';
        }
        this._introElement.style.height = '0';
    }

    /**
     * @param {boolean} value
     */
    async _setClipboardMonitorEnabled(value) {
        const generation = this._invalidateClipboardUpdates();
        const profileId = this._clipboardMonitorProfileId;
        const optionsContext = this._display.getOptionsContext();
        const targetContext = structuredClone(optionsContext);
        const isCurrent = () => (
            generation === this._clipboardMonitorEnableGeneration &&
            this._display.getOptionsProfileId() === profileId
        );
        try {
            if (profileId === null) { throw new Error('Search profile identity is unavailable'); }
            if (value) {
                const granted = await this._requestPermissions(['clipboardRead']);
                if (!isCurrent()) { return; }
                if (!granted || this._display.getOptionsContext() !== optionsContext) {
                    this._clipboardMonitorEnableCheckbox.checked = this._clipboardMonitorEnabled;
                    return;
                }
            } else {
                if (!isCurrent()) { return; }
                // Stop immediately. Start only after the enable is committed.
                this._clipboardMonitorEnabled = false;
                this._updateClipboardMonitorEnabled();
            }

            /** @type {import('settings-modifications').ScopedModificationSet} */
            const modification = {
                action: 'set',
                path: 'clipboard.enableSearchPageMonitor',
                value,
                scope: 'profile',
                profileId,
                optionsContext: targetContext,
            };
            const results = await this._display.application.api.modifySettings([modification], 'search');
            if (!Array.isArray(results) || results.length !== 1 || results[0] === null || typeof results[0] !== 'object') {
                throw new Error('Clipboard monitor update returned an invalid result');
            }
            if (results[0].error) { throw ExtensionError.deserialize(results[0].error); }
            if (results[0].result !== value) { throw new Error('Clipboard monitor update was not acknowledged'); }
            // A submitted write belongs to the profile even if navigating to
            // another lookup replaced the context while the save was in flight.
            if (isCurrent()) {
                this._clipboardMonitorOptionsValue = value;
                if (value) {
                    this._clipboardMonitorEnabled = true;
                    this._updateClipboardMonitorEnabled();
                }
            }
        } catch (error) {
            if (isCurrent()) {
                const options = await this._getSearchProfileOptions(profileId);
                if (isCurrent() && options !== null) {
                    this._clipboardMonitorEnabled = options.clipboard.enableSearchPageMonitor;
                    this._clipboardMonitorOptionsValue = this._clipboardMonitorEnabled;
                    this._updateClipboardMonitorEnabled();
                }
            }
            throw error;
        }
    }

    /** @returns {number} */
    _invalidateClipboardUpdates() {
        ++this._clipboardUpdateSequence;
        return ++this._clipboardMonitorEnableGeneration;
    }

    /** */
    _updateClipboardMonitorEnabled() {
        const enabled = this._clipboardMonitorEnabled;
        this._clipboardMonitorEnableCheckbox.checked = enabled;
        if (enabled && this._canEnableClipboardMonitor()) {
            this._clipboardMonitor.start();
        } else {
            this._clipboardMonitor.stop();
        }
    }

    /**
     * @returns {boolean}
     */
    _canEnableClipboardMonitor() {
        switch (this._searchPersistentStateController.mode) {
            case 'action-popup':
                return false;
            default:
                return true;
        }
    }

    /**
     * @param {chrome.runtime.ManifestPermission[]} permissions
     * @returns {Promise<boolean>}
     */
    _requestPermissions(permissions) {
        return new Promise((resolve) => {
            chrome.permissions.request(
                {permissions},
                (granted) => {
                    const e = chrome.runtime.lastError;
                    resolve(!e && granted);
                },
            );
        });
    }

    /**
     * @param {boolean} animate
     * @param {import('display').HistoryMode} historyMode
     * @param {boolean} lookup
     * @param {?import('settings').OptionsContextFlag[]} flags
     * @param {boolean} [liveSearch]
     */
    _search(animate, historyMode, lookup, flags, liveSearch = false) {
        ++this._clipboardUpdateSequence;
        this._cancelLiveSearch();
        if (!liveSearch) { this._updateSearchText(); }

        const query = this._queryInput.value;
        const url = window.location.href;
        if (liveSearch) {
            // Draft invalidation already cleared display.query. Read the visited
            // URL to distinguish an initial blank page from a previous lookup.
            const {history} = this._display;
            if (history?.hasNext() || (new URL(url).searchParams.get('query') && !this._isCurrentLiveSearch())) {
                historyMode = 'new';
            }
        }
        const sequence = ++this._searchRequestSequence;
        updateSearchDebugState({
            lastSearchRequest: {
                animate,
                historyMode,
                lookup,
                flags,
                query,
                sequence,
            },
        });
        const depth = this._display.depth;
        const documentTitle = document.title;
        /** @type {import('settings').OptionsContext} */
        const optionsContext = {depth, url};
        if (flags !== null) {
            optionsContext.flags = flags;
        }
        const {tabId, frameId} = this._display.application;
        /** @type {import('display').ContentDetails} */
        const details = {
            focus: false,
            historyMode,
            params: {
                query,
            },
            state: {
                focusEntry: 0,
                optionsContext,
                url,
                sentence: {text: query, offset: 0},
                documentTitle,
            },
            content: {
                dictionaryEntries: void 0,
                preserveSearchInput: liveSearch,
                animate,
                contentOrigin: {tabId, frameId},
            },
        };
        if (!lookup) { details.params.lookup = 'false'; }
        void this._display.setContent(details);
        // History is published synchronously, before the lookup completes.
        // Keep ownership local so reload and Back cannot revive an old draft.
        this._liveSearchEntryId = liveSearch ? this._display.history?.currentId ?? null : null;
    }

    /**
     * @param {boolean} shrink
     */
    _updateSearchHeight(shrink) {
        const searchTextbox = this._queryInput;
        const searchItems = [this._queryInput, this._searchButton, this._searchBackButton, this._clearButton];

        if (shrink) {
            for (const searchButton of searchItems) {
                searchButton.style.height = '0';
            }
        }
        const {scrollHeight} = searchTextbox;
        const currentHeight = searchTextbox.getBoundingClientRect().height;
        if (shrink || scrollHeight >= currentHeight - 1) {
            for (const searchButton of searchItems) {
                searchButton.style.height = `${scrollHeight}px`;
            }
        }
    }

    /** */
    _updateSearchText() {
        if (this._wanakanaEnabled) {
            // don't use convertToKanaIME since user searching has finalized the text and is no longer composing
            this._queryInput.value = convertToKana(this._queryInput.value);
        }
        this._queryInput.setSelectionRange(this._queryInput.value.length, this._queryInput.value.length);
    }

    /**
     * @param {?Element} element
     * @returns {boolean}
     */
    _isElementInput(element) {
        if (element === null) { return false; }
        switch (element.tagName.toLowerCase()) {
            case 'input':
            case 'textarea':
            case 'button':
            case 'select':
                return true;
        }
        return element instanceof HTMLElement && !!element.isContentEditable;
    }

    /** */
    async _updateProfileSelect() {
        const refreshGeneration = ++this._profileSelectRefreshGeneration;
        const {profiles, profileCurrent} = await this._display.application.api.optionsGetFull();
        if (refreshGeneration !== this._profileSelectRefreshGeneration) { return; }

        /** @type {HTMLElement} */
        const optionGroup = querySelectorNotNull(document, '#profile-select-option-group');
        while (optionGroup.firstChild) {
            optionGroup.removeChild(optionGroup.firstChild);
        }

        this._profileSelectProfiles = profiles;
        this._profileSelectContainer.hidden = profiles.length <= 1;

        const fragment = document.createDocumentFragment();
        for (let i = 0, ii = profiles.length; i < ii; ++i) {
            const {name} = profiles[i];
            const option = document.createElement('option');
            option.textContent = name;
            option.value = `${i}`;
            fragment.appendChild(option);
        }
        optionGroup.textContent = '';
        optionGroup.appendChild(fragment);
        this._profileSelect.value = `${profileCurrent}`;
    }
}
