/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2021-2022  Yomichan Authors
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

import {EventListenerCollection} from '../core/event-listener-collection.js';
import {ExtensionError} from '../core/extension-error.js';
import {log} from '../core/log.js';
import {isObjectNotArray} from '../core/object-utilities.js';
import {toError} from '../core/to-error.js';
import {deferPromise} from '../core/utilities.js';
import {AnkiNoteBuilder} from '../data/anki-note-builder.js';
import {getDynamicTemplates} from '../data/anki-template-util.js';
import {INVALID_NOTE_ID, isNoteDataValid} from '../data/anki-util.js';
import {PopupMenu} from '../dom/popup-menu.js';
import {querySelectorNotNull} from '../dom/query-selector.js';
import {TemplateRendererProxy} from '../templates/template-renderer-proxy.js';

const ANKI_NOTE_TYPE_MISMATCH = 'Cannot overwrite an Anki note of a different note type';

/**
 * @typedef {object} SaveNoteBuildOptions
 * @property {import('anki-templates-internal').Context} context
 * @property {import('settings').AnkiCardFormat} cardFormat
 * @property {string[]} tags
 * @property {import('settings').AnkiDuplicateScope} duplicateScope
 * @property {boolean} duplicateScopeCheckAllModels
 * @property {import('settings').ResultOutputMode} resultOutputMode
 * @property {import('settings').GlossaryLayoutMode} glossaryLayoutMode
 * @property {boolean} compactTags
 * @property {import('settings').AnkiScreenshotFormat} screenshotFormat
 * @property {number} screenshotQuality
 * @property {number} scanLength
 * @property {import('extension').ContentOrigin} contentOrigin
 * @property {import('settings').OptionsContext} optionsContext
 * @property {string} ankiConnectionIdentity
 * @property {import('settings').DictionariesOptions} dictionaries
 * @property {string|null} template
 * @property {Promise<string>|null} [templatePromise]
 * @property {import('settings').ProfileOptions|null} displayOptions
 * @property {Promise<Awaited<ReturnType<DisplayAnki['_getCommonNoteBuildData']>>>} [commonNoteBuildData]
 */

export class DisplayAnki {
    /**
     * @param {import('./display.js').Display} display
     * @param {import('./display-audio.js').DisplayAudio} displayAudio
     */
    constructor(display, displayAudio) {
        /** @type {import('./display.js').Display} */
        this._display = display;
        /** @type {import('./display-audio.js').DisplayAudio} */
        this._displayAudio = displayAudio;
        /** @type {?string} */
        this._ankiFieldTemplates = null;
        /** @type {?Promise<string>} */
        this._ankiFieldTemplatesPromise = null;
        /** @type {?number} */
        this._ankiFieldTemplatesOptionsGeneration = null;
        /** @type {number} */
        this._ankiFieldTemplatesCacheOptionsGeneration = 0;
        /** @type {?string} */
        this._ankiFieldTemplatesDefault = null;
        /** @type {AnkiNoteBuilder} */
        this._ankiNoteBuilder = new AnkiNoteBuilder(display.application.api, new TemplateRendererProxy());
        /** @type {?import('./display-notification.js').DisplayNotification} */
        this._errorNotification = null;
        /** @type {?EventListenerCollection} */
        this._errorNotificationEventListeners = null;
        /** @type {?import('./display-notification.js').DisplayNotification} */
        this._tagsNotification = null;
        /** @type {?import('./display-notification.js').DisplayNotification} */
        this._flagsNotification = null;
        /** @type {?Promise<void>} */
        this._updateSaveButtonsPromise = null;
        /** @type {?import('core').TokenObject} */
        this._updateDictionaryEntryDetailsToken = null;
        /** @type {EventListenerCollection} */
        this._eventListeners = new EventListenerCollection();
        /** @type {?import('display-anki').DictionaryEntryDetails[]} */
        this._dictionaryEntryDetails = null;
        /** @type {{dictionaryEntries: import('dictionary').DictionaryEntry[], fetchDuplicateNoteIds: boolean, promise: Promise<import('display-anki').DictionaryEntryDetails[]>}|null} */
        this._dictionaryEntryDetailsPreload = null;
        /** @type {?import('anki-templates-internal').Context} */
        this._noteContext = null;
        /** @type {boolean} */
        this._checkForDuplicates = false;
        /** @type {boolean} */
        this._suspendNewCards = false;
        /** @type {boolean} */
        this._compactTags = false;
        /** @type {import('settings').ResultOutputMode} */
        this._resultOutputMode = 'split';
        /** @type {import('settings').GlossaryLayoutMode} */
        this._glossaryLayoutMode = 'default';
        /** @type {import('settings').AnkiDisplayTagsAndFlags} */
        this._displayTagsAndFlags = 'never';
        /** @type {import('settings').AnkiDuplicateScope} */
        this._duplicateScope = 'collection';
        /** @type {boolean} */
        this._duplicateScopeCheckAllModels = false;
        /** @type {import('settings').AnkiDuplicateBehavior} */
        this._duplicateBehavior = 'new';
        /** @type {import('settings').AnkiScreenshotFormat} */
        this._screenshotFormat = 'png';
        /** @type {number} */
        this._screenshotQuality = 100;
        /** @type {number} */
        this._scanLength = 10;
        /** @type {import('settings').AnkiNoteGuiMode} */
        this._noteGuiMode = 'browse';
        /** @type {?number} */
        this._audioDownloadIdleTimeout = null;
        /** @type {string[]} */
        this._noteTags = [];
        /** @type {string[]} */
        this._targetTags = [];
        /** @type {import('settings').AnkiCardFormat[]} */
        this._cardFormats = [];
        /** @type {import('settings').DictionariesOptions} */
        this._dictionaries = [];
        /** @type {HTMLElement} */
        this._menuContainer = querySelectorNotNull(document, '#popup-menus');
        /** @type {(event: MouseEvent) => void} */
        this._onShowTagsBind = this._onShowTags.bind(this);
        /** @type {(event: MouseEvent) => void} */
        this._onShowFlagsBind = this._onShowFlags.bind(this);
        /** @type {(event: MouseEvent) => void} */
        this._onNoteSaveBind = this._onNoteSave.bind(this);
        /** @type {(event: MouseEvent) => void} */
        this._onViewNotesButtonClickBind = this._onViewNotesButtonClick.bind(this);
        /** @type {(event: MouseEvent) => void} */
        this._onViewNotesButtonContextMenuBind = this._onViewNotesButtonContextMenu.bind(this);
        /** @type {(event: import('popup-menu').MenuCloseEvent) => void} */
        this._onViewNotesButtonMenuCloseBind = this._onViewNotesButtonMenuClose.bind(this);
        /** @type {boolean} */
        this._forceSync = false;
        /** @type {boolean} */
        this.__noteDupeCheckFirst = false;
        /** @type {number} */
        this._ankiFieldTemplatesGeneration = 0;
        /** @type {number} */
        this._optionsGeneration = 0;
    }

    /** */
    prepare() {
        this._noteContext = this._getNoteContext();
        /* eslint-disable @stylistic/no-multi-spaces */
        this._display.hotkeyHandler.registerActions([
            ['addNote',     this._hotkeySaveAnkiNoteForSelectedEntry.bind(this)],
            ['viewNotes',   this._hotkeyViewNotesForSelectedEntry.bind(this)],
        ]);
        /* eslint-enable @stylistic/no-multi-spaces */
        this._display.on('optionsUpdated', this._onOptionsUpdated.bind(this));
        this._display.on('contentClear', this._onContentClear.bind(this));
        this._display.on('contentUpdateStart', this._onContentUpdateStart.bind(this));
        this._display.on('contentUpdateComplete', this._onContentUpdateComplete.bind(this));
        this._display.on('logDictionaryEntryData', this._onLogDictionaryEntryData.bind(this));
    }

    /**
     * @param {import('dictionary').DictionaryEntry} dictionaryEntry
     * @returns {Promise<import('display-anki').LogData>}
     */
    async getLogData(dictionaryEntry) {
        // Anki note data
        let ankiNoteData;
        let ankiNoteDataException;
        try {
            if (this._noteContext === null) { throw new Error('Note context not initialized'); }
            ankiNoteData = await this._ankiNoteBuilder.getRenderingData({
                dictionaryEntry,
                cardFormat: this._cardFormats[0],
                context: this._noteContext,
                resultOutputMode: this._resultOutputMode,
                glossaryLayoutMode: this._glossaryLayoutMode,
                compactTags: this._compactTags,
                marker: 'test',
                dictionaryStylesMap: this._ankiNoteBuilder.getDictionaryStylesMap(this._dictionaries),
            });
        } catch (e) {
            ankiNoteDataException = e;
        }

        // Anki notes
        /** @type {import('display-anki').AnkiNoteLogData[]} */
        const ankiNotes = [];
        for (const [cardFormatIndex] of this._cardFormats.entries()) {
            let note;
            let errors;
            let requirements;
            try {
                ({note: note, errors, requirements} = await this._createNote(dictionaryEntry, cardFormatIndex, []));
            } catch (e) {
                errors = [toError(e)];
            }
            /** @type {import('display-anki').AnkiNoteLogData} */
            const entry = {cardFormatIndex, note};
            if (Array.isArray(errors) && errors.length > 0) {
                entry.errors = errors;
            }
            if (Array.isArray(requirements) && requirements.length > 0) {
                entry.requirements = requirements;
            }
            ankiNotes.push(entry);
        }

        return {
            ankiNoteData,
            ankiNoteDataException: toError(ankiNoteDataException),
            ankiNotes,
        };
    }

    // Private

    /**
     * @param {import('display').EventArgument<'optionsUpdated'>} details
     */
    _onOptionsUpdated({options}) {
        ++this._optionsGeneration;
        this._dictionaryEntryDetailsPreload = null;
        const {
            general: {
                resultOutputMode,
                glossaryLayoutMode,
                compactTags,
            },
            dictionaries,
            anki: {
                tags,
                targetTags,
                duplicateScope,
                duplicateScopeCheckAllModels,
                duplicateBehavior,
                suspendNewCards,
                checkForDuplicates,
                displayTagsAndFlags,
                cardFormats,
                noteGuiMode,
                screenshot: {format, quality},
                downloadTimeout,
                forceSync,
                noteDupeCheckFirst,
            },
            scanning: {length: scanLength},
        } = options;

        this._checkForDuplicates = checkForDuplicates;
        this._suspendNewCards = suspendNewCards;
        this._compactTags = compactTags;
        this._resultOutputMode = resultOutputMode;
        this._glossaryLayoutMode = glossaryLayoutMode;
        this._displayTagsAndFlags = displayTagsAndFlags;
        this._duplicateScope = duplicateScope;
        this._duplicateScopeCheckAllModels = duplicateScopeCheckAllModels;
        // A previous prevent/overwrite selection stays in the profile when
        // duplicate checking is off. It must not govern the next save.
        this._duplicateBehavior = checkForDuplicates ? duplicateBehavior : 'new';
        this._screenshotFormat = format;
        this._screenshotQuality = quality;
        this._scanLength = scanLength;
        this._noteGuiMode = noteGuiMode;
        this._noteTags = [...tags];
        this._targetTags = [...targetTags];
        this._audioDownloadIdleTimeout = (Number.isFinite(downloadTimeout) && downloadTimeout > 0 ? downloadTimeout : null);
        this._cardFormats = cardFormats;
        this._dictionaries = dictionaries;
        this._forceSync = forceSync;
        this._noteDupeCheckFirst = noteDupeCheckFirst;

        const templatePromise = this._updateAnkiFieldTemplates(options);
        // Options refreshes may be speculative. Saves await this promise when
        // needed, while the refresh itself must never reject unobserved.
        void templatePromise.catch(() => {});
    }

    /** */
    _onContentClear() {
        this._dictionaryEntryDetailsPreload = null;
        this._updateDictionaryEntryDetailsToken = null;
        this._dictionaryEntryDetails = null;
        this._hideErrorNotification(false);
        this._eventListeners.removeAllEventListeners();
    }

    /** */
    _onContentUpdateStart() {
        this._noteContext = this._getNoteContext();
        this._dictionaryEntryDetailsPreload = null;
        // Preload data only. DOM publication still waits for contentUpdateComplete.
        // The optional quick-check path owns interim indicators, so leave its
        // ordering unchanged, as well as an already-running button update.
        if (!this._display.getOptions()?.anki.enable || !this._checkForDuplicates ||
        this._noteDupeCheckFirst || this._updateSaveButtonsPromise !== null) { return; }
        const {dictionaryEntries} = this._display;
        if (dictionaryEntries.length === 0) { return; }
        const fetchAdditionalInfo = this._isAdditionalInfoEnabled();
        const fetchDuplicateNoteIds = !this._shouldFetchDuplicateNoteIdsLazily(fetchAdditionalInfo) &&
        this._isDuplicateNoteIdLookupEnabled(fetchAdditionalInfo);
        const promise = this._getDictionaryEntryDetails(dictionaryEntries, fetchDuplicateNoteIds);
        this._dictionaryEntryDetailsPreload = {dictionaryEntries, fetchDuplicateNoteIds, promise};
        // Keep speculative work bounded by the existing update lock. A render
        // can be superseded before completion consumes its result or rejection.
        const pending = promise.then(() => {}, () => {});
        this._updateSaveButtonsPromise = pending;
        void pending.then(() => {
            if (this._updateSaveButtonsPromise === pending) {
                this._updateSaveButtonsPromise = null;
            }
        });
    }

    /** */
    _onContentUpdateComplete() {
        void this._updateDictionaryEntryDetails().catch((error) => { log.error(error); });
    }

    /**
     * @param {import('display').EventArgument<'logDictionaryEntryData'>} details
     */
    _onLogDictionaryEntryData({dictionaryEntry, promises}) {
        promises.push(this.getLogData(dictionaryEntry));
    }

    /**
     * @param {MouseEvent} e
     * @throws {Error}
     */
    _onNoteSave(e) {
        e.preventDefault();
        const element = /** @type {HTMLElement} */ (e.currentTarget);
        const cardFormatIndex = element.dataset.cardFormatIndex;
        if (!cardFormatIndex || !Number.isInteger(Number.parseInt(cardFormatIndex, 10))) {
            throw new Error(`Invalid note options index: ${cardFormatIndex}`);
        }
        const index = this._display.getElementDictionaryEntryIndex(element);
        void this._saveAnkiNote(index, Number.parseInt(cardFormatIndex, 10));
    }

    /**
     * @param {MouseEvent} e
     */
    _onShowTags(e) {
        e.preventDefault();
        const element = /** @type {HTMLElement} */ (e.currentTarget);
        const tags = element.title;
        this._showTagsNotification(tags);
    }

    /**
     * @param {MouseEvent} e
     */
    _onShowFlags(e) {
        e.preventDefault();
        const element = /** @type {HTMLElement} */ (e.currentTarget);
        const flags = element.title;
        this._showFlagsNotification(flags);
    }

    /**
     * @param {number} index
     * @param {number} cardFormatIndex
     * @returns {?HTMLButtonElement}
     */
    _createSaveButtons(index, cardFormatIndex) {
        const entry = this._getEntry(index);
        if (entry === null) { return null; }

        const container = entry.querySelector('.note-actions-container');
        if (container === null) { return null; }

        // Create button from template
        const singleNoteActionButtons = /** @type {HTMLElement} */ (this._display.displayGenerator.instantiateTemplate('action-button-container'));
        /** @type {HTMLButtonElement} */
        const saveButton = querySelectorNotNull(singleNoteActionButtons, '.action-button');
        /** @type {HTMLElement} */
        const iconSpan = querySelectorNotNull(saveButton, '.action-icon');
        // Set button properties
        const cardFormat = this._cardFormats[cardFormatIndex];
        singleNoteActionButtons.dataset.cardFormatIndex = cardFormatIndex.toString();
        saveButton.title = `Add ${cardFormat.name} note`;
        saveButton.dataset.cardFormatIndex = cardFormatIndex.toString();
        iconSpan.dataset.icon = cardFormat.icon;

        const saveButtonIndex = container.querySelectorAll('.action-button-container').length;
        if ([0, 1].includes(saveButtonIndex)) {
            saveButton.dataset.hotkey = JSON.stringify([`addNote${saveButtonIndex + 1}`, 'title', saveButton.title]);
            // eslint-disable-next-line no-underscore-dangle
            this._display._hotkeyHelpController.setHotkeyLabel(saveButton, `Add ${cardFormat.name} note ({0})`);
        } else {
            delete saveButton.dataset.hotkey;
        }
        // Add event listeners
        this._eventListeners.addEventListener(saveButton, 'click', this._onNoteSaveBind);

        // Add button to container
        container.appendChild(singleNoteActionButtons);

        return saveButton;
    }


    /**
     * @param {number} index
     * @returns {?HTMLElement}
     */
    _getEntry(index) {
        const entries = this._display.dictionaryEntryNodes;
        return index >= 0 && index < entries.length ? entries[index] : null;
    }

    /**
     * @returns {?import('anki-templates-internal').Context}
     */
    _getNoteContext() {
        const {state} = this._display.history;
        let documentTitle, url, sentence;
        if (typeof state === 'object' && state !== null) {
            ({documentTitle, url, sentence} = state);
        }
        if (typeof documentTitle !== 'string') {
            documentTitle = document.title;
        }
        if (typeof url !== 'string') {
            url = window.location.href;
        }
        const {query, fullQuery, queryOffset} = this._display;
        sentence = this._getValidSentenceData(sentence, fullQuery, queryOffset);
        return {
            url,
            sentence,
            documentTitle,
            query,
            fullQuery,
        };
    }

    /**
     * Checks if Anki has existing notes of the dictionary entries being displayed using
     * notes with only the first note field. Displays whether they are duplicates
     * or not in the pop up while the actual anki cards are being created.
     * --------------------------------------------------------------------
     * Please note that it will call "_displayWhetherDupeOrNotAndLoading" and pass an array of type NoteDupeMappings[]
     * in order to save on memory. Please see types\ext\display-anki.d.ts if you wish to edit this.
     * @param {import('dictionary').DictionaryEntry[]} dictionaryEntries
     * @param {import('core').TokenObject} renderToken
     * @param {number} optionsGeneration
     * @returns {Promise<boolean|undefined>}
     */
    async _quickDupeCheck(dictionaryEntries, renderToken, optionsGeneration) {
        const isCurrent = () => (
            this._updateDictionaryEntryDetailsToken === renderToken &&
            this._display.dictionaryEntries === dictionaryEntries &&
            this._optionsGeneration === optionsGeneration
        );
        const isAnkiConnected = await this._display.application.api.isAnkiConnected();
        if (!isCurrent()) { return false; }
        let ankiError = null;
        if (!isAnkiConnected) {
            ankiError = new Error('Anki is not connected');
            return;
        }
        const len = dictionaryEntries.length;
        const notesToCheck = [];
        const noteTargets = [];
        try {
            for (let i = 0, ii = len; i < ii; ++i) {
                const {type} = dictionaryEntries[i];
                for (const [cardFormatIndex, cardFormat] of this._cardFormats.entries()) {
                    if (cardFormat.type !== type) { continue; }
                    const note = this._tryCreateDuplicateCheckNoteFast(dictionaryEntries[i], cardFormat);
                    // Interim indicators are useful only when every first field is known
                    // synchronously. The ordinary details pass renders custom templates.
                    if (note === null) { return; }
                    notesToCheck.push(note);
                    noteTargets.push({index: i, cardFormatIndex, cardFormat});
                }
            }
        } catch (e) {
            ankiError = (e instanceof ExtensionError && e.message.includes('Anki connection failure')) ?
                new Error('Anki not connected') :
                toError(e);
            return;
        }
        if (!isCurrent()) { return false; }
        let infos;
        try {
            infos = await this._display.application.api.getAnkiNoteInfo(notesToCheck, this._isAdditionalInfoEnabled());
        } catch (e) {
            ankiError = new Error('Anki not connected');
            return;
        }
        if (!isCurrent()) { return false; }
        /** @type {import('display-anki').NoteDupeMappings[]} */
        const results = new Array(dictionaryEntries.length).fill(null).map(() => ({noteMap: new Map()}));
        const notesLength = notesToCheck.length;
        for (let i = 0, ii = notesLength; i < ii; ++i) {
            const {noteIds} = infos[i];
            const {cardFormatIndex, cardFormat, index} = noteTargets[i];
            results[index].noteMap.set(cardFormatIndex, {cardFormat, noteIds, ankiError});
        }
        this._displayWhetherDupeOrNotAndLoading(results);
        // eslint-disable-next-line no-underscore-dangle
        this._display._hotkeyHelpController.setupNode(document.documentElement);
        return true;
    }

    /**
     * Where the add buttons and view note buttons are, put temporary indicators showing if there
     * is already an Anki note for the term or not
     * @param {import('display-anki').NoteDupeMappings[]} dictionaryEntryDetails
     */
    _displayWhetherDupeOrNotAndLoading(dictionaryEntryDetails) {
        for (let entryIndex = 0, entryCount = dictionaryEntryDetails.length; entryIndex < entryCount; ++entryIndex) {
            for (const [cardFormatIndex, {noteIds, cardFormat}] of dictionaryEntryDetails[entryIndex].noteMap.entries()) {
                const entry = this._getEntry(entryIndex);
                if (entry === null) { continue; }
                const container = entry.querySelector('.note-actions-container');
                if (container === null) { continue; }
                /** @type {HTMLButtonElement} */
                const button = document.createElement('button');
                button.className = ('action-button duplicate-indicator');
                button.type = 'button';
                button.dataset.cardFormatIndex = cardFormatIndex.toString();
                button.disabled = true;
                button.style.opacity = '50%';
                button.title = 'Creating Anki notes...';
                const imgSpan = document.createElement('span');
                imgSpan.className = ('action-icon icon color-icon');
                imgSpan.dataset.icon = cardFormat.icon;
                if (this._duplicateBehavior === 'prevent') {
                    imgSpan.dataset.icon = cardFormat.icon;
                } else if (Array.isArray(noteIds) && noteIds.length > 0) {
                    const iconPrefix = this._duplicateBehavior === 'overwrite' ? 'overwrite' : 'add-duplicate';
                    imgSpan.dataset.icon = `${iconPrefix}-${cardFormat.icon}`;
                }
                button.append(imgSpan);
                container.append(button);
            }
        }
    }

    /** */
    async _updateDictionaryEntryDetails() {
        if (!this._display.getOptions()?.anki.enable) { return; }
        const {dictionaryEntries} = this._display;
        const optionsGeneration = this._optionsGeneration;
        /** @type {?import('core').TokenObject} */
        const token = {};
        this._updateDictionaryEntryDetailsToken = token;
        const isCurrent = () => (
            this._updateDictionaryEntryDetailsToken === token &&
            this._display.dictionaryEntries === dictionaryEntries &&
            this._optionsGeneration === optionsGeneration
        );
        if (this._updateSaveButtonsPromise !== null) {
            await this._updateSaveButtonsPromise;
        }
        if (!isCurrent()) { return; }

        const {promise, resolve} = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
        try {
            this._updateSaveButtonsPromise = promise;
            const fetchAdditionalInfo = this._isAdditionalInfoEnabled();
            const lazyFetchDuplicateNoteIds = this._shouldFetchDuplicateNoteIdsLazily(fetchAdditionalInfo);
            if (this._checkForDuplicates === true && this._noteDupeCheckFirst === true) {
                try {
                    const quickCheckCurrent = await this._quickDupeCheck(dictionaryEntries, token, optionsGeneration);
                    if (quickCheckCurrent === false) { return; }
                } catch (error) {
                    log.error(error);
                }
                if (!isCurrent()) { return; }
            }
            const fetchDuplicateNoteIds = !lazyFetchDuplicateNoteIds && this._isDuplicateNoteIdLookupEnabled(fetchAdditionalInfo);
            const preload = this._dictionaryEntryDetailsPreload;
            this._dictionaryEntryDetailsPreload = null;
            const dictionaryEntryDetails = await (
                preload !== null && preload.dictionaryEntries === dictionaryEntries && preload.fetchDuplicateNoteIds === fetchDuplicateNoteIds ?
                    preload.promise :
                    this._getDictionaryEntryDetails(dictionaryEntries, fetchDuplicateNoteIds)
            );
            if (!isCurrent()) { return; }
            this._dictionaryEntryDetails = dictionaryEntryDetails;
            this._updateSaveButtons(dictionaryEntryDetails);
            // eslint-disable-next-line no-underscore-dangle
            this._display._hotkeyHelpController.setupNode(document.documentElement);
            if (lazyFetchDuplicateNoteIds) {
                void this._populateLazyDuplicateNoteIds(dictionaryEntries, token).catch((error) => {
                    if (isCurrent()) { log.error(error); }
                });
            }
        } finally {
            resolve();
            if (this._updateSaveButtonsPromise === promise) {
                this._updateSaveButtonsPromise = null;
            }
        }
    }

    /**
     * @param {HTMLButtonElement} button
     * @param {number[]} noteIds
     * @throws {Error}
     */
    _updateSaveButtonForDuplicateBehavior(button, noteIds) {
        const behavior = this._duplicateBehavior;
        if (behavior === 'prevent') {
            button.disabled = true;
            button.title = 'Duplicate notes are disabled';

            return;
        }

        const cardFormatIndex = button.dataset.cardFormatIndex;
        if (typeof cardFormatIndex === 'undefined') { throw new Error('Invalid note options index'); }
        const cardFormatIndexNumber = Number.parseInt(cardFormatIndex, 10);
        if (Number.isNaN(cardFormatIndexNumber)) { throw new Error('Invalid note options index'); }
        const cardFormat = this._cardFormats[cardFormatIndexNumber];

        const verb = behavior === 'overwrite' ? 'Overwrite' : 'Add duplicate';
        const iconPrefix = behavior === 'overwrite' ? 'overwrite' : 'add-duplicate';
        const target = `${cardFormat.name} note`;

        if (behavior === 'overwrite') {
            button.dataset.overwrite = 'true';
            if (!noteIds.some((id) => id !== INVALID_NOTE_ID)) {
                button.disabled = true;
            }
        } else {
            delete button.dataset.overwrite;
        }

        const title = `${verb} ${target}`;
        button.setAttribute('title', title);

        // eslint-disable-next-line no-underscore-dangle
        const hotkeyLabel = this._display._hotkeyHelpController.getHotkeyLabel(button);
        if (hotkeyLabel) {
            // eslint-disable-next-line no-underscore-dangle
            this._display._hotkeyHelpController.setHotkeyLabel(button, `${title} ({0})`); // {0} is a placeholder that gets replaced with the actual hotkey combination. For example, "Add expression (Ctrl+1)" or "Overwrite reading (Ctrl+2)"
        }

        const actionIcon = button.querySelector('.action-icon');
        if (actionIcon instanceof HTMLElement) {
            actionIcon.dataset.icon = `${iconPrefix}-${cardFormat.icon}`;
        }
    }

    /**
     * Used to remove the temporary duplicate-indicator elements
     * from _displayWhetherDupeOrNotAndLoading
     * so the real ones take their place
     */
    _removeDupeIndicators() {
        if (this._checkForDuplicates === false) { return; }
        for (const element of document.getElementById('dictionary-entries')?.querySelectorAll('.duplicate-indicator') ?? []) {
            element.remove();
        }
    }

    /**
     * @param {import('display-anki').DictionaryEntryDetails[]} dictionaryEntryDetails
     */
    _updateSaveButtons(dictionaryEntryDetails) {
        if (this._checkForDuplicates && this._noteDupeCheckFirst) { this._removeDupeIndicators(); }
        const displayTagsAndFlags = this._displayTagsAndFlags;
        for (let entryIndex = 0, entryCount = dictionaryEntryDetails.length; entryIndex < entryCount; ++entryIndex) {
            for (const [cardFormatIndex, {canAdd, isDuplicate, noteIds, noteInfos, ankiError}] of dictionaryEntryDetails[entryIndex].noteMap.entries()) {
                const button = this._createSaveButtons(entryIndex, cardFormatIndex);
                if (button !== null) {
                    button.disabled = !canAdd;
                    button.hidden = (ankiError !== null);
                    if (ankiError && ankiError.message !== 'Anki not connected') {
                        log.error(ankiError);
                    }

                    // If entry has noteIds, show the "add duplicate" button.
                    if (Array.isArray(noteIds) && noteIds.length > 0) {
                        this._updateSaveButtonForDuplicateBehavior(button, noteIds);
                        if (this._duplicateBehavior === 'overwrite') {
                            const targetId = noteIds.find((id) => id !== INVALID_NOTE_ID);
                            const target = noteInfos?.find((info) => info?.noteId === targetId);
                            if (target && target.modelName !== this._cardFormats[cardFormatIndex].model) {
                                button.disabled = true;
                                button.title = ANKI_NOTE_TYPE_MISMATCH;
                            }
                        }
                    } else if (isDuplicate && this._duplicateBehavior === 'prevent') {
                        this._updateSaveButtonForDuplicateBehavior(button, [INVALID_NOTE_ID]);
                    }
                }

                const validNoteIds = noteIds?.filter((id) => id !== INVALID_NOTE_ID) ?? [];

                this._createViewNoteButton(entryIndex, cardFormatIndex, validNoteIds, Array.isArray(noteInfos) ? noteInfos : []);

                if (displayTagsAndFlags !== 'never' && Array.isArray(noteInfos)) {
                    this._setupTagsIndicator(entryIndex, cardFormatIndex, noteInfos);
                    this._setupFlagsIndicator(entryIndex, cardFormatIndex, noteInfos);
                }
            }
        }
    }

    /**
     * @param {number} i
     * @param {number} cardFormatIndex
     * @param {(?import('anki').NoteInfo)[]} noteInfos
     */
    _setupTagsIndicator(i, cardFormatIndex, noteInfos) {
        const entry = this._getEntry(i);
        if (entry === null) { return; }

        const container = entry.querySelector(`[data-card-format-index="${cardFormatIndex}"]`);
        if (container === null) { return; }

        const tagsIndicator = /** @type {HTMLButtonElement} */ (this._display.displayGenerator.instantiateTemplate('note-action-button-view-tags'));
        if (tagsIndicator === null) { return; }

        const displayTags = new Set();
        for (const item of noteInfos) {
            if (item === null) { continue; }
            for (const tag of item.tags) {
                displayTags.add(tag);
            }
        }
        if (this._displayTagsAndFlags === 'non-standard') {
            for (const tag of this._noteTags) {
                displayTags.delete(tag);
            }
        } else if (this._displayTagsAndFlags === 'custom') {
            const tagsToRemove = [];
            for (const tag of displayTags) {
                if (typeof tag === 'string' && !this._targetTags.includes(tag)) {
                    tagsToRemove.push(tag);
                }
            }
            for (const tag of tagsToRemove) {
                displayTags.delete(tag);
            }
        }

        if (displayTags.size > 0) {
            tagsIndicator.disabled = false;
            tagsIndicator.hidden = false;
            tagsIndicator.title = `Card tags: ${[...displayTags].join(', ')}`;
            tagsIndicator.addEventListener('click', this._onShowTagsBind);
            container.appendChild(tagsIndicator);
        }
    }

    /**
     * @param {number} i
     * @param {number} cardFormatIndex
     * @param {(?import('anki').NoteInfo)[]} noteInfos
     */
    _setupFlagsIndicator(i, cardFormatIndex, noteInfos) {
        const entry = this._getEntry(i);
        if (entry === null) { return; }

        const container = entry.querySelector(`[data-card-format-index="${cardFormatIndex}"]`);
        if (container === null) { return; }

        const flagsIndicator = /** @type {HTMLButtonElement} */ (this._display.displayGenerator.instantiateTemplate('note-action-button-view-flags'));
        if (flagsIndicator === null) { return; }

        /** @type {Set<string>} */
        const displayFlags = new Set();
        for (const item of noteInfos) {
            if (item === null) { continue; }
            for (const cardInfo of item.cardsInfo) {
                // Anki stores the user flag in the low three bits of flags.
                const flag = cardInfo.flags & 7;
                if (flag !== 0) { displayFlags.add(this._getFlagName(flag)); }
            }
        }

        if (displayFlags.size > 0) {
            flagsIndicator.disabled = false;
            flagsIndicator.hidden = false;
            flagsIndicator.title = `Card flags: ${[...displayFlags].join(', ')}`;
            /** @type {HTMLElement | null} */
            const flagsIndicatorIcon = flagsIndicator.querySelector('.action-icon');
            if (flagsIndicatorIcon !== null && flagsIndicator instanceof HTMLElement) {
                flagsIndicatorIcon.style.background = this._getFlagColor(displayFlags);
            }
            flagsIndicator.addEventListener('click', this._onShowFlagsBind);
            container.appendChild(flagsIndicator);
        }
    }

    /**
     * @param {string} message
     */
    _showTagsNotification(message) {
        if (this._tagsNotification === null) {
            this._tagsNotification = this._display.createNotification(true);
        }

        this._tagsNotification.setContent(message);
        this._tagsNotification.open();
    }

    /**
     * @param {string} message
     */
    _showFlagsNotification(message) {
        if (this._flagsNotification === null) {
            this._flagsNotification = this._display.createNotification(true);
        }

        this._flagsNotification.setContent(message);
        this._flagsNotification.open();
    }

    /**
     * @param {unknown} cardFormatStringIndex
     */
    _hotkeySaveAnkiNoteForSelectedEntry(cardFormatStringIndex) {
        if (typeof cardFormatStringIndex !== 'string') { return; }
        const cardFormatIndex = Number.parseInt(cardFormatStringIndex, 10);
        if (Number.isNaN(cardFormatIndex)) { return; }
        const index = this._display.selectedIndex;
        const entry = this._getEntry(index);
        if (entry === null) { return; }
        const container = entry.querySelector('.note-actions-container');
        if (container === null) { return; }
        /** @type {HTMLButtonElement | null} */
        const nthButton = container.querySelector(`.action-button[data-action=save-note][data-card-format-index="${cardFormatIndex}"]`);
        if (nthButton === null) { return; }
        void this._saveAnkiNote(index, cardFormatIndex);
    }

    /**
     * @param {number} dictionaryEntryIndex
     * @param {number} cardFormatIndex
     */
    async _saveAnkiNote(dictionaryEntryIndex, cardFormatIndex) {
        const dictionaryEntries = this._display.dictionaryEntries;
        const dictionaryEntryDetails = this._dictionaryEntryDetails;
        if (!(
            dictionaryEntryDetails !== null &&
            dictionaryEntryIndex >= 0 &&
            dictionaryEntryIndex < dictionaryEntries.length &&
            dictionaryEntryIndex < dictionaryEntryDetails.length
        )) {
            return;
        }
        const dictionaryEntry = dictionaryEntries[dictionaryEntryIndex];
        const details = dictionaryEntryDetails[dictionaryEntryIndex].noteMap.get(cardFormatIndex);
        if (typeof details === 'undefined') { return; }

        const button = this._saveButtonFind(dictionaryEntryIndex, cardFormatIndex);
        if (button === null || button.disabled) { return; }

        // Bind this accepted save to the render and duplicate metadata it was
        // started for. An index can refer to a different entry after a render.
        const entryNode = this._getEntry(dictionaryEntryIndex);
        const entryDetails = dictionaryEntryDetails[dictionaryEntryIndex];
        const optionsGeneration = this._optionsGeneration;
        let overwriteNoteDetails;
        let overwriteFieldOptions;
        let overwrite;
        let suspendNewCards;
        let forceSync;
        const duplicateBehavior = this._duplicateBehavior;
        const enforceDuplicateCheck = this._checkForDuplicates && duplicateBehavior !== 'new';
        /** @type {SaveNoteBuildOptions|null} */
        let noteBuildOptions = null;
        const snapshotErrors = [];
        try {
            const cardFormat = structuredClone(this._cardFormats[cardFormatIndex]);
            const ankiConnectionIdentity = this._getAnkiConnectionIdentity();
            overwriteNoteDetails = structuredClone(details);
            overwriteFieldOptions = structuredClone(cardFormat.fields);
            overwrite = button.dataset.overwrite === 'true';
            suspendNewCards = this._suspendNewCards;
            forceSync = this._forceSync;
            const dictionaries = structuredClone(this._dictionaries);
            const noteContext = structuredClone(this._noteContext);
            if (noteContext === null) { throw new Error('Note context not initialized'); }
            const displayOptions = structuredClone(this._display.getOptions());
            let template = null;
            if (this._ankiFieldTemplatesCacheOptionsGeneration === optionsGeneration) {
                template = this._ankiFieldTemplates;
            }
            noteBuildOptions = {
                context: noteContext,
                cardFormat,
                tags: [...this._noteTags],
                duplicateScope: this._duplicateScope,
                duplicateScopeCheckAllModels: this._duplicateScopeCheckAllModels,
                resultOutputMode: this._resultOutputMode,
                glossaryLayoutMode: this._glossaryLayoutMode,
                compactTags: this._compactTags,
                screenshotFormat: this._screenshotFormat,
                screenshotQuality: this._screenshotQuality,
                scanLength: this._scanLength,
                contentOrigin: structuredClone(this._display.getContentOrigin()),
                optionsContext: structuredClone(this._display.getOptionsContext()),
                ankiConnectionIdentity,
                dictionaries,
                template,
                templatePromise: this._ankiFieldTemplatesOptionsGeneration === optionsGeneration ? this._ankiFieldTemplatesPromise : null,
                displayOptions,
            };
            if (noteBuildOptions.template === null && noteBuildOptions.templatePromise === null && displayOptions !== null && this._ankiFieldTemplatesOptionsGeneration === optionsGeneration) {
                noteBuildOptions.templatePromise = this._updateAnkiFieldTemplates(displayOptions);
                void noteBuildOptions.templatePromise.catch(() => {});
            }
            const commonNoteBuildData = this._getCommonNoteBuildData(cardFormatIndex, noteBuildOptions);
            noteBuildOptions.commonNoteBuildData = commonNoteBuildData;
            void commonNoteBuildData.catch(() => {});
        } catch (e) {
            snapshotErrors.push(toError(e));
        }
        const isCurrentSaveOwner = () => (
            this._display.dictionaryEntries === dictionaryEntries &&
            this._display.dictionaryEntries[dictionaryEntryIndex] === dictionaryEntry &&
            this._dictionaryEntryDetails?.[dictionaryEntryIndex] === entryDetails &&
            this._optionsGeneration === optionsGeneration &&
            this._getEntry(dictionaryEntryIndex) === entryNode &&
            entryNode?.contains(button) === true
        );

        /** @type {Error[]} */
        const allErrors = [];

        if (snapshotErrors.length === 0) { button.disabled = true; }
        // Slow media or Anki requests can outlast the cooldown. Release only
        // after both finish, including failures that arrive after the timer.
        let saveCompleted = false;
        let cooldownElapsed = false;
        const updateSaveButton = () => {
            // Media, suspension or sync can warn even when the note was added.
            // In prevent mode, only a failed insertion should allow another try.
            if (saveCompleted && cooldownElapsed && snapshotErrors.length === 0 && isCurrentSaveOwner() && (duplicateBehavior !== 'prevent' || !details.isDuplicate)) {
                button.disabled = false;
            }
        };
        setTimeout(() => {
            cooldownElapsed = true;
            updateSaveButton();
        }, 2500);

        if (snapshotErrors.length === 0 && isCurrentSaveOwner()) { this._hideErrorNotification(true); }

        const progressIndicatorVisible = this._display.progressIndicatorVisible;
        const overrideToken = (isCurrentSaveOwner() ? progressIndicatorVisible.setOverride(true) : null);
        let progressOverrideCleared = false;
        const clearProgressOverride = () => {
            if (progressOverrideCleared) { return; }
            progressOverrideCleared = true;
            if (overrideToken !== null) { progressIndicatorVisible.clearOverride(overrideToken); }
        };
        try {
            if (snapshotErrors.length > 0) { throw snapshotErrors[0]; }
            if (noteBuildOptions === null) { throw new Error('Note build context not initialized'); }
            const {requirements} = await this._createNote(dictionaryEntry, cardFormatIndex, [], noteBuildOptions);
            if (!isCurrentSaveOwner()) { clearProgressOverride(); }
            const {note, errors, requirements: outputRequirements} = await this._createNote(dictionaryEntry, cardFormatIndex, requirements, noteBuildOptions);
            if (!isCurrentSaveOwner()) { clearProgressOverride(); }
            allErrors.push(...errors);

            const error = this._getAddNoteRequirementsError(requirements, outputRequirements);
            if (error !== null) { allErrors.push(error); }
            if (overwrite) {
                const overwrittenNote = await this._getOverwrittenNote(note, dictionaryEntryIndex, cardFormatIndex, overwriteNoteDetails, overwriteFieldOptions, noteBuildOptions.ankiConnectionIdentity);
                if (overwrittenNote === null) {
                    allErrors.push(new Error('Could not determine which duplicate note to overwrite'));
                } else {
                    await this._updateAnkiNote(overwrittenNote, allErrors, noteBuildOptions.ankiConnectionIdentity);
                }
            } else {
                // A different popup may have saved this note since the initial
                // probe. Let Anki enforce the same scope at insertion time.
                const noteToAdd = enforceDuplicateCheck ? {...note, options: {...note.options, allowDuplicate: false}} : note;
                await this._addNewAnkiNote(noteToAdd, allErrors, button, dictionaryEntryIndex, isCurrentSaveOwner, suspendNewCards, forceSync, noteBuildOptions.ankiConnectionIdentity);
            }
        } catch (e) {
            allErrors.push(toError(e));
        } finally {
            if (isCurrentSaveOwner() && allErrors.some((error) => error instanceof ExtensionError && isObjectNotArray(error.data) && error.data.code === 'ankiConnectionChanged')) {
                // Refresh only authoritative read state. The failed write may
                // already have committed, so a retry remains a user action.
                try {
                    await this._recoverAnkiConnection(dictionaryEntries, dictionaryEntryIndex, entryNode, allErrors);
                } catch (error) {
                    allErrors.push(toError(error));
                }
            }
            saveCompleted = true;
            updateSaveButton();
            clearProgressOverride();
        }

        if (isCurrentSaveOwner()) {
            if (allErrors.length > 0) {
                this._showErrorNotification(allErrors);
            } else {
                this._hideErrorNotification(true);
            }
        }
    }

    /**
     * @returns {string}
     * @throws {ExtensionError} The display has no authoritative destination yet.
     */
    _getAnkiConnectionIdentity() {
        const identity = this._display.getAnkiConnectionIdentity();
        if (typeof identity === 'string' && identity.length > 0) { return identity; }
        const error = new ExtensionError('Anki connection identity is unavailable; refresh settings before saving');
        error.data = {code: 'ankiConnectionChanged'};
        throw error;
    }

    /**
     * @param {import('dictionary').DictionaryEntry[]} entries
     * @param {number} entryIndex
     * @param {?HTMLElement} entryNode
     * @param {Error[]} errors
     */
    async _recoverAnkiConnection(entries, entryIndex, entryNode, errors) {
        await this._display.updateOptions();
        if (this._display.dictionaryEntries !== entries || this._getEntry(entryIndex) !== entryNode) { return; }
        const generation = this._optionsGeneration;
        this._onContentClear();
        for (const node of this._display.dictionaryEntryNodes) {
            node.querySelector('.note-actions-container')?.replaceChildren();
        }
        await this._updateDictionaryEntryDetails();
        if (this._optionsGeneration === generation && this._display.dictionaryEntries === entries && this._getEntry(entryIndex) === entryNode) {
            this._showErrorNotification(errors);
        }
    }

    /**
     * @param {number} dictionaryEntryIndex
     * @param {number} cardFormatIndex
     * @returns {?HTMLButtonElement}
     */
    _saveButtonFind(dictionaryEntryIndex, cardFormatIndex) {
        const entry = this._getEntry(dictionaryEntryIndex);
        if (entry === null) { return null; }
        const container = entry.querySelector('.note-actions-container');
        if (container === null) { return null; }
        const singleNoteActionButtonContainer = container.querySelector(`[data-card-format-index="${cardFormatIndex}"]`);
        if (singleNoteActionButtonContainer === null) { return null; }
        return singleNoteActionButtonContainer.querySelector('.action-button[data-action=save-note]');
    }

    /**
     * @param {import('anki').Note} note
     * @param {number} dictionaryEntryIndex
     * @param {number} cardFormatIndex
     * @param {import('display-anki').DictionaryEntryNoteDetails} [noteDetails]
     * @param {import('settings').AnkiCardFormat['fields']} [fieldOptions]
     * @param {string} [ankiConnectionIdentity]
     * @returns {Promise<import('anki').NoteWithId | null>}
     */
    async _getOverwrittenNote(note, dictionaryEntryIndex, cardFormatIndex, noteDetails, fieldOptions, ankiConnectionIdentity = this._getAnkiConnectionIdentity()) {
        const allEntryDetails = this._dictionaryEntryDetails;
        if (typeof noteDetails === 'undefined' && !(allEntryDetails !== null && dictionaryEntryIndex >= 0 && dictionaryEntryIndex < allEntryDetails.length)) {
            return null;
        }
        const relevantEntryDetails = allEntryDetails?.[dictionaryEntryIndex];
        const relevantNoteDetails = noteDetails ?? relevantEntryDetails?.noteMap.get(cardFormatIndex);
        if (typeof relevantNoteDetails === 'undefined') { return null; }
        const {noteIds} = relevantNoteDetails;
        if (noteIds === null) { return null; }
        const overwriteId = noteIds.find((id) => id !== INVALID_NOTE_ID);
        if (typeof overwriteId === 'undefined') { return null; }
        fieldOptions ??= this._cardFormats[cardFormatIndex].fields;
        if (!fieldOptions) { return null; }

        // Keep the accepted duplicate target, but merge with its current fields.
        // Cached fields can predate another save or an edit in Anki. A note
        // just added from this result may not have cached note info yet.
        const currentNoteInfos = await this._display.application.api.getAnkiNotesInfo([overwriteId], ankiConnectionIdentity);
        const overwriteInfo = currentNoteInfos.find((info) => info !== null && info.noteId === overwriteId);
        if (!overwriteInfo) { return null; }
        if (overwriteInfo.modelName !== note.modelName) { throw new Error(ANKI_NOTE_TYPE_MISMATCH); }
        const existingFields = overwriteInfo.fields;
        const newValues = note.fields;

        /** @type {import('anki').NoteFields} */
        const noteFields = {};
        for (const [field, newValue] of Object.entries(newValues)) {
            const overwriteMode = fieldOptions[field].overwriteMode;
            if (overwriteMode === 'skip') { continue; }
            const existingField = existingFields[field];
            if (typeof existingField === 'undefined') {
                throw new Error(`The Anki note no longer contains the field ${field}`);
            }
            noteFields[field] = this._getOverwrittenField(existingField.value, newValue, overwriteMode);
        }
        return {
            ...note,
            fields: noteFields,
            id: overwriteId,
        };
    }

    /**
     * @param {string} existingValue
     * @param {string} newValue
     * @param {import('settings').AnkiNoteFieldOverwriteMode} overwriteMode
     * @returns {string}
     */
    _getOverwrittenField(existingValue, newValue, overwriteMode) {
        switch (overwriteMode) {
            case 'overwrite':
                return newValue;
            case 'skip':
                return existingValue;
            case 'append':
                return existingValue + newValue;
            case 'prepend':
                return newValue + existingValue;
            case 'coalesce':
                return existingValue || newValue;
            case 'coalesce-new':
                return newValue || existingValue;
        }
    }

    /**
     * @param {import('anki').Note} note
     * @param {Error[]} allErrors
     * @param {HTMLButtonElement} button
     * @param {number} dictionaryEntryIndex
     * @param {() => boolean} [isCurrentSaveOwner]
     * @param {boolean} [suspendNewCards]
     * @param {boolean} [forceSync]
     * @param {string} [ankiConnectionIdentity]
     */
    async _addNewAnkiNote(note, allErrors, button, dictionaryEntryIndex, isCurrentSaveOwner = () => true, suspendNewCards = this._suspendNewCards, forceSync = this._forceSync, ankiConnectionIdentity = this._getAnkiConnectionIdentity()) {
        let noteId = null;
        let addNoteOkay = false;
        try {
            noteId = await this._display.application.api.addAnkiNote(note, ankiConnectionIdentity);
            addNoteOkay = true;
        } catch (e) {
            allErrors.length = 0;
            allErrors.push(toError(e));
        }

        if (addNoteOkay) {
            if (noteId === null) {
                allErrors.push(new Error('Note could not be added'));
            } else {
                if (suspendNewCards) {
                    try {
                        const suspended = await this._display.application.api.suspendAnkiCardsForNote(noteId, ankiConnectionIdentity);
                        if (suspended === 0) { allErrors.push(new Error('The note was added, but Anki did not suspend any cards')); }
                    } catch (e) {
                        allErrors.push(toError(e));
                    }
                }
                if (isCurrentSaveOwner()) {
                    const cardFormatIndex = this._getCardFormatIndex(button);
                    const details = this._dictionaryEntryDetails?.[dictionaryEntryIndex]?.noteMap.get(cardFormatIndex);
                    if (typeof details !== 'undefined') {
                        details.isDuplicate = true;
                        details.noteIds = [...new Set([...(details.noteIds ?? []).filter((id) => id !== INVALID_NOTE_ID), noteId])];
                    }
                    this._updateSaveButtonForDuplicateBehavior(button, [noteId]);
                    this._updateViewNoteButton(dictionaryEntryIndex, cardFormatIndex, [noteId]);
                }

                if (forceSync) {
                    try {
                        await this._display.application.api.forceSync(ankiConnectionIdentity);
                    } catch (e) {
                        allErrors.push(toError(e));
                    }
                }
            }
        }
    }

    /**
     * @param {HTMLButtonElement} button
     * @returns {number}
     * @throws {Error}
     */
    _getCardFormatIndex(button) {
        const cardFormatIndex = button.dataset.cardFormatIndex;
        if (typeof cardFormatIndex === 'undefined') { throw new Error('Invalid card format index'); }
        const cardFormatIndexNumber = Number.parseInt(cardFormatIndex, 10);
        if (Number.isNaN(cardFormatIndexNumber)) { throw new Error('Invalid card format index'); }
        return cardFormatIndexNumber;
    }

    /**
     * @param {number} dictionaryEntryIndex
     * @param {number} cardFormatIndex
     * @param {number[]} noteIds
     */
    _updateViewNoteButton(dictionaryEntryIndex, cardFormatIndex, noteIds) {
        const entry = this._getEntry(dictionaryEntryIndex);
        if (entry === null) { return; }
        const singleNoteActions = entry.querySelector(`[data-card-format-index="${cardFormatIndex}"]`);
        if (singleNoteActions === null) { return; }
        /** @type {HTMLButtonElement | null} */
        let viewNoteButton = singleNoteActions.querySelector('.action-button[data-action=view-note]');
        if (viewNoteButton === null) {
            viewNoteButton = this._createViewNoteButton(dictionaryEntryIndex, cardFormatIndex, noteIds, []);
        }
        if (viewNoteButton === null) { return; }
        const newNoteIds = new Set([...this._getNodeNoteIds(viewNoteButton), ...noteIds]);
        viewNoteButton.dataset.noteIds = [...newNoteIds].join(' ');
        this._setViewButtonBadge(viewNoteButton);
        viewNoteButton.hidden = false;
    }

    /**
     * @param {import('anki').NoteWithId | null} noteWithId
     * @param {Error[]} allErrors
     * @param {string} [ankiConnectionIdentity]
     */
    async _updateAnkiNote(noteWithId, allErrors, ankiConnectionIdentity = this._getAnkiConnectionIdentity()) {
        if (noteWithId === null) { return; }

        try {
            await this._display.application.api.updateAnkiNote(noteWithId, ankiConnectionIdentity);
        } catch (e) {
            allErrors.length = 0;
            allErrors.push(toError(e));
        }
    }

    /**
     * @param {import('anki-note-builder').Requirement[]} requirements
     * @param {import('anki-note-builder').Requirement[]} outputRequirements
     * @returns {?DisplayAnkiError}
     */
    _getAddNoteRequirementsError(requirements, outputRequirements) {
        if (outputRequirements.length === 0) { return null; }

        let count = 0;
        for (const requirement of outputRequirements) {
            const {type} = requirement;
            switch (type) {
                case 'audio':
                case 'clipboardImage':
                    break;
                default:
                    ++count;
                    break;
            }
        }
        if (count === 0) { return null; }

        const error = new DisplayAnkiError('The created card may not have some content');
        error.requirements = requirements;
        error.outputRequirements = outputRequirements;
        return error;
    }

    /**
     * @param {Error[]} errors
     * @param {(DocumentFragment|Node|Error)[]} [displayErrors]
     */
    _showErrorNotification(errors, displayErrors) {
        if (typeof displayErrors === 'undefined') { displayErrors = errors; }

        if (this._errorNotificationEventListeners !== null) {
            this._errorNotificationEventListeners.removeAllEventListeners();
        }

        if (this._errorNotification === null) {
            this._errorNotification = this._display.createNotification(false);
            this._errorNotificationEventListeners = new EventListenerCollection();
        }

        const content = this._display.displayGenerator.createAnkiNoteErrorsNotificationContent(displayErrors);
        for (const node of content.querySelectorAll('.anki-note-error-log-link')) {
            /** @type {EventListenerCollection} */ (this._errorNotificationEventListeners).addEventListener(node, 'click', () => {
                log.log({ankiNoteErrors: errors});
            }, false);
        }

        this._errorNotification.setContent(content);
        this._errorNotification.open();
    }

    /**
     * @param {boolean} animate
     */
    _hideErrorNotification(animate) {
        if (this._errorNotification === null) { return; }
        this._errorNotification.close(animate);
        /** @type {EventListenerCollection} */ (this._errorNotificationEventListeners).removeAllEventListeners();
    }

    /**
     * @param {import('settings').ProfileOptions} options
     * @returns {Promise<string>}
     */
    async _updateAnkiFieldTemplates(options) {
        const generation = ++this._ankiFieldTemplatesGeneration;
        const optionsGeneration = this._optionsGeneration;
        this._ankiFieldTemplatesOptionsGeneration = optionsGeneration;
        const promise = this._getAnkiFieldTemplates(options).then((templates) => {
            if (generation === this._ankiFieldTemplatesGeneration && optionsGeneration === this._optionsGeneration) {
                this._ankiFieldTemplates = templates;
                this._ankiFieldTemplatesCacheOptionsGeneration = optionsGeneration;
            }
            return templates;
        }).catch((error) => {
            if (this._ankiFieldTemplatesPromise === promise && this._ankiFieldTemplatesOptionsGeneration === optionsGeneration) {
                this._ankiFieldTemplatesPromise = null;
            }
            throw error;
        });
        this._ankiFieldTemplatesPromise = promise;
        return promise;
    }

    /**
     * @param {import('settings').ProfileOptions} options
     * @returns {Promise<string>}
     */
    async _getAnkiFieldTemplates(options) {
        const dictionaryInfo = await this._display.application.api.getDictionaryInfo();
        const staticTemplates = await this._getStaticAnkiFieldTemplates(options);
        const dynamicTemplates = getDynamicTemplates(options, dictionaryInfo);
        return staticTemplates + dynamicTemplates;
    }

    /**
     * @param {import('settings').ProfileOptions} options
     * @returns {Promise<string>}
     */
    async _getStaticAnkiFieldTemplates(options) {
        let templates = options.anki.fieldTemplates;
        if (typeof templates === 'string') { return templates; }

        templates = this._ankiFieldTemplatesDefault;
        if (typeof templates === 'string') { return templates; }

        templates = await this._display.application.api.getDefaultAnkiFieldTemplates();
        this._ankiFieldTemplatesDefault = templates;
        return templates;
    }

    /**
     * Checks whether fetching additional information (e.g. tags and flags, or overwrite) is enabled
     * based on the current instance's display settings and duplicate handling behavior.
     * @returns {boolean} - True if additional info fetching is enabled, false otherwise.
     */
    _isAdditionalInfoEnabled() {
        return this._displayTagsAndFlags !== 'never' || this._duplicateBehavior === 'overwrite';
    }

    /**
     * Checks whether duplicate note IDs are required for the current UI state.
     * @param {boolean} fetchAdditionalInfo
     * @returns {boolean}
     */
    _isDuplicateNoteIdLookupEnabled(fetchAdditionalInfo) {
        return fetchAdditionalInfo || this._duplicateBehavior !== 'prevent';
    }

    /**
     * Checks whether duplicate note IDs should be fetched after the initial duplicate-status preload.
     * @param {boolean} fetchAdditionalInfo
     * @returns {boolean}
     */
    _shouldFetchDuplicateNoteIdsLazily(fetchAdditionalInfo) {
        return this._checkForDuplicates && !fetchAdditionalInfo && this._duplicateBehavior === 'new';
    }

    /**
     * @param {import('dictionary').DictionaryEntry[]} dictionaryEntries
     * @param {boolean} [_fetchDuplicateNoteIds]
     * @param {((
     *  dictionaryEntryIndex: number,
     *  cardFormatIndex: number,
     *  dictionaryEntry: import('dictionary').DictionaryEntry,
     *  cardFormat: import('settings').AnkiCardFormat,
     * ) => boolean)|null} [filter]
     * @returns {Promise<import('display-anki').DictionaryEntryDetails[]>}
     */
    async _getDictionaryEntryDetails(dictionaryEntries, _fetchDuplicateNoteIds = true, filter = null) {
        /** @type {(import('anki').Note|Promise<import('anki').Note>)[]} */
        const notePromises = [];
        let hasAsyncNotes = false;
        const noteTargets = [];
        /** @type {Map<number, ReturnType<DisplayAnki['_getCommonNoteBuildData']>>} */
        const commonNoteBuildDataPromises = new Map();
        /**
         * @param {number} cardFormatIndex
         * @returns {ReturnType<DisplayAnki['_getCommonNoteBuildData']>}
         */
        const getCommonNoteBuildData = (cardFormatIndex) => {
            let promise = commonNoteBuildDataPromises.get(cardFormatIndex);
            if (typeof promise === 'undefined') {
                promise = this._getCommonNoteBuildData(cardFormatIndex);
                commonNoteBuildDataPromises.set(cardFormatIndex, promise);
            }
            return promise;
        };
        for (let i = 0, ii = dictionaryEntries.length; i < ii; ++i) {
            const dictionaryEntry = dictionaryEntries[i];
            const {type} = dictionaryEntry;
            for (const [cardFormatIndex, cardFormat] of this._cardFormats.entries()) {
                if (cardFormat.type !== type) { continue; }
                if (typeof filter === 'function' && !filter(i, cardFormatIndex, dictionaryEntry, cardFormat)) { continue; }
                const fastNote = this._tryCreateDuplicateCheckNoteFast(dictionaryEntry, cardFormat);
                if (fastNote === null) { hasAsyncNotes = true; }
                const notePromise = (
                    fastNote !== null ?
                        fastNote :
                        (async () => this._createDuplicateCheckNoteWithCommonBuildData(dictionaryEntry, await getCommonNoteBuildData(cardFormatIndex)))()
                );
                notePromises.push(notePromise);
                noteTargets.push({index: i, cardFormatIndex, cardFormat});
            }
        }

        /** @type {import('display-anki').DictionaryEntryDetails[]} */
        const results = new Array(dictionaryEntries.length).fill(null).map(() => ({noteMap: new Map()}));
        if (notePromises.length === 0) {
            return results;
        }

        // Standard first-field probes need no template work. Dispatch them
        // before the renderer occupies this thread instead of yielding first.
        // Promise.all also accepts synchronous first-field notes beside async notes.
        // eslint-disable-next-line @typescript-eslint/await-thenable -- preserve native mixed-value aggregation without wrapping notes.
        const notes = hasAsyncNotes ? await Promise.all(notePromises) : /** @type {import('anki').Note[]} */ (notePromises);
        const validNotes = [];
        const validNoteIndices = [];
        for (let i = 0, ii = notes.length; i < ii; ++i) {
            const note = notes[i];
            if (note.deckName.length > 0 && note.modelName.length > 0) {
                validNotes.push(note);
                validNoteIndices.push(i);
            } else {
                const {cardFormatIndex, cardFormat, index} = noteTargets[i];
                results[index].noteMap.set(cardFormatIndex, {
                    cardFormat,
                    canAdd: false,
                    valid: false,
                    isDuplicate: false,
                    noteIds: null,
                    ankiError: null,
                });
            }
        }

        let infos;
        let ankiError = null;
        const fetchAdditionalInfo = this._isAdditionalInfoEnabled();
        try {
            if (this._checkForDuplicates) {
                infos = await this._display.application.api.getAnkiNoteInfo(
                    validNotes,
                    fetchAdditionalInfo,
                );
            } else {
                const isAnkiConnected = await this._display.application.api.isAnkiConnected();
                infos = this._getAnkiNoteInfoForceValueIfValid(validNotes, isAnkiConnected);
                ankiError = isAnkiConnected ? null : new Error('Anki not connected');
            }
        } catch (e) {
            infos = this._getAnkiNoteInfoForceValueIfValid(validNotes, false);
            ankiError = (e instanceof ExtensionError && e.message.includes('Anki connection failure')) ?
                new Error('Anki not connected') :
                toError(e);
        }

        for (let infoIndex = 0, ii = validNoteIndices.length; infoIndex < ii; ++infoIndex) {
            const noteIndex = validNoteIndices[infoIndex];
            const {
                canAdd,
                valid,
                isDuplicate,
                noteIds,
                noteInfos,
            } = infos[infoIndex] ?? {canAdd: false, valid: false, isDuplicate: false, noteIds: null, noteInfos: []};
            const {cardFormatIndex, cardFormat, index} = noteTargets[noteIndex];
            results[index].noteMap.set(cardFormatIndex, {cardFormat, canAdd, valid, isDuplicate, noteIds, noteInfos, ankiError});
        }
        return results;
    }

    /**
     * @param {import('dictionary').DictionaryEntry[]} dictionaryEntries
     * @param {import('core').TokenObject} token
     * @returns {Promise<void>}
     */
    async _populateLazyDuplicateNoteIds(dictionaryEntries, token) {
        const currentDetails = this._dictionaryEntryDetails;
        if (currentDetails === null) { return; }
        const optionsGeneration = this._optionsGeneration;

        const duplicateDetails = await this._getDictionaryEntryDetails(
            dictionaryEntries,
            true,
            (dictionaryEntryIndex, cardFormatIndex) => {
                const details = currentDetails[dictionaryEntryIndex]?.noteMap.get(cardFormatIndex);
                return details?.isDuplicate === true && !details.noteIds?.some((id) => id !== INVALID_NOTE_ID);
            },
        );
        if (
            this._updateDictionaryEntryDetailsToken !== token ||
            this._display.dictionaryEntries !== dictionaryEntries ||
            this._optionsGeneration !== optionsGeneration ||
            this._dictionaryEntryDetails !== currentDetails
        ) { return; }

        let hasUpdates = false;
        for (let dictionaryEntryIndex = 0; dictionaryEntryIndex < duplicateDetails.length; ++dictionaryEntryIndex) {
            for (const [cardFormatIndex, updatedDetails] of duplicateDetails[dictionaryEntryIndex].noteMap.entries()) {
                if (!Array.isArray(updatedDetails.noteIds) || updatedDetails.noteIds.length === 0) { continue; }
                const existingDetails = currentDetails[dictionaryEntryIndex].noteMap.get(cardFormatIndex);
                if (typeof existingDetails === 'undefined') { continue; }

                // A save may have completed after this duplicate search began.
                const validNoteIds = updatedDetails.noteIds.filter((id) => id !== INVALID_NOTE_ID);
                const savedNoteIds = existingDetails.noteIds?.filter((id) => id !== INVALID_NOTE_ID) ?? [];
                existingDetails.noteIds = savedNoteIds.length > 0 ?
                    [...new Set([...savedNoteIds, ...validNoteIds])] :
                    updatedDetails.noteIds;
                if (Array.isArray(updatedDetails.noteInfos)) {
                    existingDetails.noteInfos = updatedDetails.noteInfos;
                }

                const saveButton = this._saveButtonFind(dictionaryEntryIndex, cardFormatIndex);
                if (saveButton !== null) {
                    this._updateSaveButtonForDuplicateBehavior(saveButton, updatedDetails.noteIds);
                }
                if (validNoteIds.length > 0) {
                    this._updateViewNoteButton(dictionaryEntryIndex, cardFormatIndex, validNoteIds);
                }
                hasUpdates = true;
            }
        }

        if (hasUpdates) {
            // eslint-disable-next-line no-underscore-dangle
            this._display._hotkeyHelpController.setupNode(document.documentElement);
        }
    }

    /**
     * @param {import('anki').Note[]} notes
     * @param {boolean} canAdd
     * @returns {import('anki').NoteInfoWrapper[]}
     */
    _getAnkiNoteInfoForceValueIfValid(notes, canAdd) {
        const results = [];
        for (const note of notes) {
            const valid = isNoteDataValid(note);
            results.push({canAdd: (valid ? canAdd : valid), valid, isDuplicate: false, noteIds: null});
        }
        return results;
    }

    /**
     * @param {number} cardFormatIndex
     * @returns {Promise<{
     *  context: import('anki-templates-internal').Context,
     *  cardFormat: import('settings').AnkiCardFormat,
     *  template: string,
     *  dictionaryStylesMap: Map<string, string>,
     * }>}
     * @param {SaveNoteBuildOptions} [saveOptions]
     */
    async _getCommonNoteBuildData(cardFormatIndex, saveOptions) {
        const context = saveOptions?.context ?? this._noteContext;
        if (context === null) { throw new Error('Note context not initialized'); }
        const cardFormat = saveOptions?.cardFormat ?? this._cardFormats?.[cardFormatIndex];
        if (typeof cardFormat === 'undefined') { throw new Error('Unsupported note type}'); }
        let template;
        if (typeof saveOptions === 'undefined') {
            if (this._ankiFieldTemplatesCacheOptionsGeneration !== this._optionsGeneration || typeof this._ankiFieldTemplates !== 'string') {
                const options = this._display.getOptions();
                if (options) {
                    const promise = this._ankiFieldTemplatesPromise ?? this._updateAnkiFieldTemplates(options);
                    template = await promise;
                }
            }
            if (typeof template !== 'string') { template = this._ankiFieldTemplates; }
        } else {
            template = saveOptions.template;
            if (typeof template !== 'string' && saveOptions.templatePromise !== null && typeof saveOptions.templatePromise !== 'undefined') {
                template = await saveOptions.templatePromise;
            } else if (typeof template !== 'string' && saveOptions.displayOptions) {
                template = await this._getAnkiFieldTemplates(saveOptions.displayOptions);
            }
        }
        if (typeof template !== 'string') { throw new Error('Invalid template'); }
        const dictionaryStylesMap = this._ankiNoteBuilder.getDictionaryStylesMap(saveOptions?.dictionaries ?? this._dictionaries);
        return {context, cardFormat, template, dictionaryStylesMap};
    }

    /**
     * @param {import('dictionary').DictionaryEntry} dictionaryEntry
     * @param {number} cardFormatIndex
     * @returns {Promise<import('anki').Note>}
     */
    async _createDuplicateCheckNote(dictionaryEntry, cardFormatIndex) {
        return await this._createDuplicateCheckNoteWithCommonBuildData(dictionaryEntry, await this._getCommonNoteBuildData(cardFormatIndex));
    }

    /**
     * @param {import('dictionary').DictionaryEntry} dictionaryEntry
     * @param {{
     *  context: import('anki-templates-internal').Context,
     *  cardFormat: import('settings').AnkiCardFormat,
     *  template: string,
     *  dictionaryStylesMap: Map<string, string>,
     * }} commonNoteBuildData
     * @returns {Promise<import('anki').Note>}
     */
    async _createDuplicateCheckNoteWithCommonBuildData(dictionaryEntry, {context, cardFormat, template, dictionaryStylesMap}) {
        return await this._ankiNoteBuilder.createDuplicateCheckNote({
            dictionaryEntry,
            cardFormat,
            context,
            template,
            tags: this._noteTags,
            duplicateScope: this._duplicateScope,
            duplicateScopeCheckAllModels: this._duplicateScopeCheckAllModels,
            resultOutputMode: this._resultOutputMode,
            glossaryLayoutMode: this._glossaryLayoutMode,
            compactTags: this._compactTags,
            dictionaryStylesMap,
        });
    }

    /**
     * @param {import('dictionary').DictionaryEntry} dictionaryEntry
     * @param {import('settings').AnkiCardFormat} cardFormat
     * @returns {import('anki').Note|null}
     */
    _tryCreateDuplicateCheckNoteFast(dictionaryEntry, cardFormat) {
        const options = this._display.getOptions();
        return this._ankiNoteBuilder.createDuplicateCheckNoteFast({
            dictionaryEntry,
            cardFormat,
            tags: this._noteTags,
            duplicateScope: this._duplicateScope,
            duplicateScopeCheckAllModels: this._duplicateScopeCheckAllModels,
            resultOutputMode: this._resultOutputMode,
            // Custom Anki templates can redefine even built-in markers. The
            // shortcut is safe only when no custom template string is active.
            allowStandardFieldMarkerFastPath: typeof options?.anki.fieldTemplates !== 'string',
        });
    }

    /**
     * @param {import('dictionary').DictionaryEntry} dictionaryEntry
     * @param {number} cardFormatIndex
     * @param {import('anki-note-builder').Requirement[]} requirements
     * @param {SaveNoteBuildOptions} [saveOptions]
     * @returns {Promise<import('display-anki').CreateNoteResult>}
     */
    async _createNote(dictionaryEntry, cardFormatIndex, requirements, saveOptions) {
        const {context, cardFormat, template, dictionaryStylesMap} = await (saveOptions?.commonNoteBuildData ?? this._getCommonNoteBuildData(cardFormatIndex));
        const saved = saveOptions ?? /** @type {SaveNoteBuildOptions} */ ({});
        const contentOrigin = saveOptions?.contentOrigin ?? this._display.getContentOrigin();
        const details = this._ankiNoteBuilder.getDictionaryEntryDetailsForNote(dictionaryEntry);
        const audioDetails = this._getAnkiNoteMediaAudioDetails(details);
        const optionsContext = saveOptions?.optionsContext ?? this._display.getOptionsContext();

        const {note, errors, requirements: outputRequirements} = await this._ankiNoteBuilder.createNote({
            dictionaryEntry,
            cardFormat: saved.cardFormat ?? cardFormat,
            context: saved.context ?? context,
            template,
            tags: saved.tags ?? this._noteTags,
            duplicateScope: saved.duplicateScope ?? this._duplicateScope,
            duplicateScopeCheckAllModels: saved.duplicateScopeCheckAllModels ?? this._duplicateScopeCheckAllModels,
            resultOutputMode: saved.resultOutputMode ?? this._resultOutputMode,
            glossaryLayoutMode: saved.glossaryLayoutMode ?? this._glossaryLayoutMode,
            compactTags: saved.compactTags ?? this._compactTags,
            mediaOptions: {
                ankiConnectionIdentity: saved.ankiConnectionIdentity,
                audio: audioDetails,
                screenshot: {
                    format: saved.screenshotFormat ?? this._screenshotFormat,
                    quality: saved.screenshotQuality ?? this._screenshotQuality,
                    contentOrigin,
                },
                textParsing: {
                    optionsContext,
                    scanLength: saved.scanLength ?? this._scanLength,
                },
            },
            requirements,
            dictionaryStylesMap,
            // Accepted saves must not write diagnostic placeholders into Anki.
            // Diagnostic callers still receive the rendered note and errors.
            throwOnRenderError: typeof saveOptions !== 'undefined',
        });
        return {note, errors, requirements: outputRequirements};
    }

    /**
     * @param {unknown} sentence
     * @param {string} fallback
     * @param {number} fallbackOffset
     * @returns {import('anki-templates-internal').ContextSentence}
     */
    _getValidSentenceData(sentence, fallback, fallbackOffset) {
        let text;
        let offset;
        if (typeof sentence === 'object' && sentence !== null) {
            ({text, offset} = /** @type {import('core').UnknownObject} */ (sentence));
        }
        if (typeof text !== 'string') {
            text = fallback;
            // Search URL offsets use UTF-16, while Anki sentence offsets count
            // complete Unicode code points.
            const prefix = fallback.slice(0, fallbackOffset);
            offset = [...prefix].length;
        } else {
            if (typeof offset !== 'number') { offset = 0; }
        }
        return {text, offset};
    }

    /**
     * @param {import('api').InjectAnkiNoteMediaDefinitionDetails} details
     * @returns {?import('anki-note-builder').AudioMediaOptions}
     */
    _getAnkiNoteMediaAudioDetails(details) {
        if (details.type !== 'term') { return null; }
        const {sources, preferredAudioIndex, enableDefaultAudioSources} = this._displayAudio.getAnkiNoteMediaAudioDetails(details.term, details.reading);
        const languageSummary = this._display.getLanguageSummary();
        return {
            sources,
            preferredAudioIndex,
            idleTimeout: this._audioDownloadIdleTimeout,
            languageSummary,
            enableDefaultAudioSources,
        };
    }

    // View note functions

    /**
     * @param {MouseEvent} e
     */
    _onViewNotesButtonClick(e) {
        const element = /** @type {HTMLElement} */ (e.currentTarget);
        e.preventDefault();
        if (e.shiftKey) {
            this._showViewNotesMenu(element);
        } else {
            void this._viewNotes(element);
        }
    }

    /**
     * @param {MouseEvent} e
     */
    _onViewNotesButtonContextMenu(e) {
        const element = /** @type {HTMLElement} */ (e.currentTarget);
        e.preventDefault();
        this._showViewNotesMenu(element);
    }

    /**
     * @param {import('popup-menu').MenuCloseEvent} e
     */
    _onViewNotesButtonMenuClose(e) {
        const {detail: {action, item}} = e;
        switch (action) {
            case 'viewNotes':
                if (item !== null) {
                    void this._viewNotes(item);
                }
                break;
        }
    }

    /**
     * @param {number} index
     * @param {number} cardFormatIndex
     * @param {number[]} noteIds
     * @param {(?import('anki').NoteInfo)[]} noteInfos
     * @returns {?HTMLButtonElement}
     */
    _createViewNoteButton(index, cardFormatIndex, noteIds, noteInfos) {
        if (noteIds.length === 0) { return null; }
        let viewNoteButton = /** @type {HTMLButtonElement} */ (this._display.displayGenerator.instantiateTemplate('note-action-button-view-note'));
        if (viewNoteButton === null) { return null; }
        const disabled = (noteIds.length === 0);
        viewNoteButton.disabled = disabled;
        viewNoteButton.hidden = disabled;
        viewNoteButton.dataset.noteIds = noteIds.join(' ');

        viewNoteButton = this._setViewNoteButtonCardState(noteInfos, viewNoteButton);

        this._setViewButtonBadge(viewNoteButton);

        const entry = this._getEntry(index);
        if (entry === null) { return null; }

        const container = entry.querySelector('.note-actions-container');
        if (container === null) { return null; }
        const singleNoteActionButtonContainer = container.querySelector(`[data-card-format-index="${cardFormatIndex}"]`);
        if (singleNoteActionButtonContainer === null) { return null; }
        singleNoteActionButtonContainer.appendChild(viewNoteButton);

        this._eventListeners.addEventListener(viewNoteButton, 'click', this._onViewNotesButtonClickBind);
        this._eventListeners.addEventListener(viewNoteButton, 'contextmenu', this._onViewNotesButtonContextMenuBind);
        this._eventListeners.addEventListener(viewNoteButton, 'menuClose', this._onViewNotesButtonMenuCloseBind);

        return viewNoteButton;
    }

    /**
     * @param {(?import('anki').NoteInfo)[]} noteInfos
     * @param {HTMLButtonElement} viewNoteButton
     * @returns {HTMLButtonElement}
     */
    _setViewNoteButtonCardState(noteInfos, viewNoteButton) {
        if (this._isAdditionalInfoEnabled() === false || noteInfos.length === 0) { return viewNoteButton; }

        const cardStates = [];
        for (const item of noteInfos) {
            if (item === null) { continue; }
            for (const cardInfo of item.cardsInfo) {
                cardStates.push(cardInfo.cardState);
            }
        }

        const highestState = this._getHighestPriorityCardState(cardStates);
        const dataIcon = /** @type {HTMLElement} */ (viewNoteButton.querySelector('.icon[data-icon^="view-note"]'));
        dataIcon.dataset.icon = highestState !== 'new' ? `view-note-${highestState}` : 'view-note';

        const label = `View added note (${highestState})`;
        viewNoteButton.title = label;
        viewNoteButton.dataset.hotkey = JSON.stringify(['viewNotes', 'title', `${label} ({0})`]);
        return viewNoteButton;
    }

    /**
     * @param {HTMLButtonElement} viewNoteButton
     */
    _setViewButtonBadge(viewNoteButton) {
        /** @type {?HTMLElement} */
        const badge = viewNoteButton.querySelector('.action-button-badge');
        const noteIds = this._getNodeNoteIds(viewNoteButton);
        if (badge !== null) {
            const badgeData = badge.dataset;
            if (noteIds.length > 1) {
                badgeData.icon = 'plus-thick';
                badge.hidden = false;
            } else {
                delete badgeData.icon;
                badge.hidden = true;
            }
        }
    }

    /**
     * @param {HTMLElement} node
     */
    async _viewNotes(node) {
        const noteIds = this._getNodeNoteIds(node);
        if (noteIds.length === 0) { return; }
        try {
            await this._display.application.api.viewNotes(noteIds, this._noteGuiMode, false);
        } catch (e) {
            const displayErrors = (
                toError(e).message === 'Mode not supported' ?
                [this._display.displayGenerator.instantiateTemplateFragment('footer-notification-anki-view-note-error')] :
                void 0
            );
            this._showErrorNotification([toError(e)], displayErrors);
            return;
        }
    }

    /**
     * @param {HTMLElement} node
     */
    _showViewNotesMenu(node) {
        const noteIds = this._getNodeNoteIds(node);
        if (noteIds.length === 0) { return; }

        /** @type {HTMLElement} */
        const menuContainerNode = this._display.displayGenerator.instantiateTemplate('view-note-button-popup-menu');
        /** @type {HTMLElement} */
        const menuBodyNode = querySelectorNotNull(menuContainerNode, '.popup-menu-body');

        for (let i = 0, ii = noteIds.length; i < ii; ++i) {
            const noteId = noteIds[i];
            /** @type {HTMLElement} */
            const item = this._display.displayGenerator.instantiateTemplate('view-note-button-popup-menu-item');
            /** @type {Element} */
            const label = querySelectorNotNull(item, '.popup-menu-item-label');
            label.textContent = `Note ${i + 1}: ${noteId}`;
            item.dataset.menuAction = 'viewNotes';
            item.dataset.noteIds = `${noteId}`;
            menuBodyNode.appendChild(item);
        }

        this._menuContainer.appendChild(menuContainerNode);
        const popupMenu = new PopupMenu(node, menuContainerNode);
        popupMenu.prepare();
    }

    /**
     * @param {HTMLElement} node
     * @returns {number[]}
     */
    _getNodeNoteIds(node) {
        const {noteIds} = node.dataset;
        const results = [];
        if (typeof noteIds === 'string' && noteIds.length > 0) {
            for (const noteId of noteIds.split(' ')) {
                const noteIdInt = Number.parseInt(noteId, 10);
                if (Number.isFinite(noteIdInt)) {
                    results.push(noteIdInt);
                }
            }
        }
        return results;
    }

    /**
     * @param {number} index
     * @returns {?HTMLButtonElement}
     */
    _getViewNoteButton(index) {
        const entry = this._getEntry(index);
        return entry !== null ? entry.querySelector('.action-button[data-action=view-note]') : null;
    }

    /**
     * @param {unknown} cardFormatStringIndex
     */
    _hotkeyViewNotesForSelectedEntry(cardFormatStringIndex) {
        if (typeof cardFormatStringIndex !== 'string') { return; }
        const cardFormatIndex = Number.parseInt(cardFormatStringIndex, 10);
        if (Number.isNaN(cardFormatIndex)) { return; }
        const index = this._display.selectedIndex;
        const entry = this._getEntry(index);
        if (entry === null) { return; }
        const container = entry.querySelector('.note-actions-container');
        if (container === null) { return; }
        /** @type {HTMLButtonElement | null} */
        const nthButton = container.querySelector(`.action-button-container[data-card-format-index="${cardFormatIndex}"] .action-button[data-action=view-note]`);
        if (nthButton === null) { return; }
        void this._viewNotes(nthButton);
    }

    /**
     * @param {number} flag
     * @returns {string}
     */
    _getFlagName(flag) {
        /** @type {Record<number, string>} */
        const flagNamesDict = {
            1: 'Red',
            2: 'Orange',
            3: 'Green',
            4: 'Blue',
            5: 'Pink',
            6: 'Turquoise',
            7: 'Purple',
        };
        if (flag in flagNamesDict) {
            return flagNamesDict[flag];
        }
        return '';
    }

    /**
     * @param {Set<string>} flags
     * @returns {string}
     */
    _getFlagColor(flags) {
        /** @type {Record<string, import('display-anki').RGB>} */
        const flagColorsDict = {
            Red: {red: 248, green: 113, blue: 113},
            Orange: {red: 253, green: 186, blue: 116},
            Green: {red: 134, green: 239, blue: 172},
            Blue: {red: 96, green: 165, blue: 250},
            Pink: {red: 240, green: 171, blue: 252},
            Turquoise: {red: 94, green: 234, blue: 212},
            Purple: {red: 192, green: 132, blue: 252},
        };

        const gradientSliceSize = 100 / flags.size;
        let currentGradientPercent = 0;

        const gradientSlices = [];
        for (const flag of flags) {
            const flagColor = flagColorsDict[flag];
            gradientSlices.push(
                'rgb(' + flagColor.red + ',' + flagColor.green + ',' + flagColor.blue + ') ' + currentGradientPercent + '%',
                'rgb(' + flagColor.red + ',' + flagColor.green + ',' + flagColor.blue + ') ' + (currentGradientPercent + gradientSliceSize) + '%',
            );
            currentGradientPercent += gradientSliceSize;
        }

        return 'linear-gradient(to right,' + gradientSlices.join(',') + ')';
    }

    /**
     * Get the highest priority state from a list of Anki queue states.
     * Source: https://github.com/ankidroid/Anki-Android/wiki/Database-Structure#cards
     *
     * Priority order:
     *   - -3, -2 → "buried"
     *   - -1 → "suspended"
     *   -  2 → "review"
     *   -  1, 3 → "learning"
     *   -  0 → "new" (default fallback)
     * @param {number[]} cardStates Array of queue state integers.
     * @returns {"buried" | "suspended" | "review" | "learning" | "new" } - The highest priority state found.
     */
    _getHighestPriorityCardState(cardStates) {
        if (cardStates.includes(-3) || cardStates.includes(-2)) {
            return 'buried';
        }
        if (cardStates.includes(-1)) {
            return 'suspended';
        }
        if (cardStates.includes(2)) {
            return 'review';
        }
        if (cardStates.includes(1) || cardStates.includes(3)) {
            return 'learning';
        }
        return 'new';
    }
}

class DisplayAnkiError extends Error {
    /**
     * @param {string} message
     */
    constructor(message) {
        super(message);
        /** @type {string} */
        this.name = 'DisplayAnkiError';
        /** @type {?import('anki-note-builder').Requirement[]} */
        this._requirements = null;
        /** @type {?import('anki-note-builder').Requirement[]} */
        this._outputRequirements = null;
    }

    /** @type {?import('anki-note-builder').Requirement[]} */
    get requirements() { return this._requirements; }
    set requirements(value) { this._requirements = value; }
    /** @type {?import('anki-note-builder').Requirement[]} */
    get outputRequirements() { return this._outputRequirements; }
    set outputRequirements(value) { this._outputRequirements = value; }
}
