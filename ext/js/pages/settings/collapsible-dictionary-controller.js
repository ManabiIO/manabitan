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

import {isDictionaryImportBusyError} from '../../core/dictionary-import-busy-error.js';
import {isDictionaryStorageUnavailableError} from '../../core/dictionary-storage-unavailable-error.js';
import {EventListenerCollection} from '../../core/event-listener-collection.js';
import {log} from '../../core/log.js';
import {querySelectorNotNull} from '../../dom/query-selector.js';
import {createDictionaryRowOwnership, getDictionaryRowOwnership} from './dictionary-row-ownership.js';

export class CollapsibleDictionaryController {
    /**
     * @param {import('./settings-controller.js').SettingsController} settingsController
     */
    constructor(settingsController) {
        /** @type {import('./settings-controller.js').SettingsController} */
        this._settingsController = settingsController;
        /** @type {?import('core').TokenObject} */
        this._getDictionaryInfoToken = null;
        /** @type {Map<string, import('dictionary-importer').Summary>} */
        this._dictionaryInfoMap = new Map();
        /** @type {EventListenerCollection} */
        this._eventListeners = new EventListenerCollection();
        /** @type {HTMLElement} */
        this._container = querySelectorNotNull(document, '#collapsible-dictionary-list');
        /** @type {HTMLSelectElement[]} */
        this._selects = [];
        /** @type {?HTMLSelectElement} */
        this._allSelect = null;
        /** @type {number} */
        this._optionsRenderRequest = 0;
        /** @type {number} */
        this._allSelectRefreshRequest = 0;
        /** @type {ReturnType<typeof setTimeout>|null} */
        this._importDatabaseUpdateTimer = null;
    }

    /** */
    async prepare() {
        this._settingsController.application.on('databaseUpdated', (details) => this._onDatabaseUpdatedEvent(details));
        this._settingsController.on('optionsChanged', this._onOptionsChanged.bind(this));
        // Event payload is not the internal database refresh token.
        this._settingsController.on('dictionarySettingsReordered', () => this._onDictionarySettingsReordered().catch((error) => { log.error(error); }));

        await this._onDatabaseUpdated();
    }

    // Private

    /** @param {import('application').EventArgument<'databaseUpdated'>} details */
    _onDatabaseUpdatedEvent(details) {
        if (details?.cause === 'import') {
            if (this._importDatabaseUpdateTimer !== null) {
                clearTimeout(this._importDatabaseUpdateTimer);
            }
            this._importDatabaseUpdateTimer = setTimeout(() => {
                this._importDatabaseUpdateTimer = null;
                void this._onDatabaseUpdated(details).catch((error) => { log.error(error); });
            }, 100);
            return;
        }
        if (this._importDatabaseUpdateTimer !== null) {
            clearTimeout(this._importDatabaseUpdateTimer);
            this._importDatabaseUpdateTimer = null;
        }
        void this._onDatabaseUpdated(details).catch((error) => { log.error(error); });
    }

    /** @param {import('application').EventArgument<'databaseUpdated'>} [databaseUpdate] */
    async _onDatabaseUpdated(databaseUpdate) {
        /** @type {import('core').TokenObject} */
        const token = {};
        this._getDictionaryInfoToken = token;
        try {
            let dictionaries;
            try {
                dictionaries = await this._settingsController.getDictionaryInfo(databaseUpdate);
            } catch (error) {
                // Mutation owns metadata until its databaseUpdated publication.
                // Keep the last usable controls and wait for that event.
                if (isDictionaryImportBusyError(error)) { return; }
                if (isDictionaryStorageUnavailableError(error)) {
                    // A later database update can refresh this section after reset.
                    log.error(error);
                    return;
                }
                throw error;
            }
            if (this._getDictionaryInfoToken !== token) { return; }

            // Metadata is global. Publish it before reading profile options so
            // a newer options event can render against the same dictionary list.
            this._dictionaryInfoMap = new Map(dictionaries.map((entry) => [entry.title, entry]));
            await this._onDictionarySettingsReordered(token);
        } finally {
            if (this._getDictionaryInfoToken === token) {
                this._getDictionaryInfoToken = null;
            }
        }
    }

    /**
     * @param {import('settings-controller').EventArgument<'optionsChanged'>} details
     */
    _onOptionsChanged({options, optionsContext}) {
        const optionsProfileId = 'profileId' in optionsContext ? optionsContext.profileId : null;
        if (this._settingsController.getOptionsContext().index !== optionsContext.index || this._settingsController.getOptionsContext().profileId !== optionsProfileId) { return; }
        // An options event supersedes any older asynchronous settings snapshot.
        ++this._optionsRenderRequest;
        ++this._allSelectRefreshRequest;
        this._eventListeners.removeAllEventListeners();
        this._selects = [];

        const fragment = document.createDocumentFragment();

        this._setupAllSelect(fragment);

        const {dictionaries} = options;
        const profileId = optionsProfileId ?? '';
        for (let i = 0, ii = dictionaries.length; i < ii; ++i) {
            const dictionarySettings = dictionaries[i];
            const {name} = dictionarySettings;
            const dictionaryInfo = this._dictionaryInfoMap.get(name);
            if (!dictionaryInfo?.counts?.terms?.total && !dictionaryInfo?.counts?.kanji?.total) {
                continue;
            }

            const select = this._addSelect(fragment, name, `rev.${dictionaryInfo.revision}`);
            select.dataset.setting = `dictionaries[${i}].definitionsCollapsible`;
            createDictionaryRowOwnership(select, profileId, i, dictionarySettings, 'collapsible');
            this._eventListeners.addEventListener(select, 'settingChanged', this._onDefinitionsCollapsibleChange.bind(this), false);

            this._selects.push(select);
        }

        this._updateAllSelect(options);
        const container = /** @type {HTMLElement} */ (this._container);
        container.textContent = '';
        container.appendChild(fragment);
    }

    /** */
    _onDefinitionsCollapsibleChange() {
        void this._updateAllSelectFresh().catch((error) => {
            log.error(error);
        });
    }

    /**
     * @param {Event} e
     */
    _onAllSelectChange(e) {
        const {value} = /** @type {HTMLSelectElement} */ (e.currentTarget);
        const value2 = this._normalizeDictionaryDefinitionsCollapsible(value);
        if (value2 === null) { return; }
        void this._setDefinitionsCollapsibleAll(value2).catch((error) => {
            log.error(error);
            // Reconcile the all-selector with persisted settings after failure.
            void this._updateAllSelectFresh().catch((refreshError) => {
                log.error(refreshError);
            });
        });
    }

    /** */
    /**
     * @param {import('core').TokenObject|null|import('settings-controller').EventArgument<'dictionarySettingsReordered'>} [token]
     */
    async _onDictionarySettingsReordered(token = null) {
        const request = ++this._optionsRenderRequest;
        const optionsContext = this._settingsController.getOptionsContext();
        const options = await this._settingsController.getOptions();
        if (
            request !== this._optionsRenderRequest ||
            (token !== null && this._getDictionaryInfoToken !== token) ||
            this._settingsController.getOptionsContext().index !== optionsContext.index ||
            this._settingsController.getOptionsContext().profileId !== optionsContext.profileId
        ) {
            return;
        }
        this._onOptionsChanged({options, optionsContext});
    }

    /**
     * @param {DocumentFragment} fragment
     */
    _setupAllSelect(fragment) {
        const select = this._addSelect(fragment, 'All', '');

        const option = document.createElement('option');
        option.value = 'varies';
        option.textContent = 'Varies';
        option.disabled = true;
        select.appendChild(option);

        this._eventListeners.addEventListener(select, 'change', this._onAllSelectChange.bind(this), false);

        this._allSelect = select;
    }

    /**
     * @param {DocumentFragment} fragment
     * @param {string} dictionary
     * @param {string} version
     * @returns {HTMLSelectElement}
     */
    _addSelect(fragment, dictionary, version) {
        const node = this._settingsController.instantiateTemplate('collapsible-dictionary-item');
        fragment.appendChild(node);

        /** @type {HTMLElement} */
        const nameNode = querySelectorNotNull(node, '.dictionary-title');
        nameNode.textContent = dictionary;

        /** @type {HTMLElement} */
        const versionNode = querySelectorNotNull(node, '.dictionary-revision');
        versionNode.textContent = version;

        return querySelectorNotNull(node, '.definitions-collapsible');
    }

    /** */
    async _updateAllSelectFresh() {
        const request = ++this._allSelectRefreshRequest;
        const select = this._allSelect;
        const optionsContext = this._settingsController.getOptionsContext();
        const options = await this._settingsController.getOptions();
        if (
            request !== this._allSelectRefreshRequest ||
            this._allSelect !== select ||
            this._settingsController.getOptionsContext().index !== optionsContext.index ||
            this._settingsController.getOptionsContext().profileId !== optionsContext.profileId
        ) {
            return;
        }
        this._updateAllSelect(options);
    }

    /**
     * @param {import('settings').ProfileOptions} options
     */
    _updateAllSelect(options) {
        let value = null;
        let varies = false;
        // Frequency-only dictionaries and unavailable settings rows have no
        // control in this dialog. Keep their saved preferences independent.
        for (const select of this._selects) {
            const owner = getDictionaryRowOwnership(select);
            if (!owner) { continue; }
            const row = options.dictionaries[owner.index];
            if (!row || row.name !== owner.expectedEntry.name) { continue; }
            const {definitionsCollapsible} = row;
            if (value === null) {
                value = definitionsCollapsible;
            } else if (value !== definitionsCollapsible) {
                varies = true;
                break;
            }
        }

        if (this._allSelect !== null) {
            this._allSelect.disabled = value === null;
            this._allSelect.value = (varies || value === null ? 'varies' : value);
        }
    }

    /**
     * @param {import('settings').DictionaryDefinitionsCollapsible} value
     */
    async _setDefinitionsCollapsibleAll(value) {
        const selects = this._selects;
        const optionsContext = this._settingsController.getOptionsContext();
        const options = await this._settingsController.getOptions();
        if (selects !== this._selects || this._settingsController.getOptionsContext().index !== optionsContext.index || this._settingsController.getOptionsContext().profileId !== optionsContext.profileId) { return; }
        /** @type {import('settings-modifications').Modification[]} */
        const targets = [];
        for (const select of selects) {
            const owner = getDictionaryRowOwnership(select);
            if (!owner || owner.profileId !== (optionsContext.profileId ?? '') || JSON.stringify(owner.expectedEntry) !== JSON.stringify(options.dictionaries[owner.index])) {
                await this._settingsController.refresh();
                return;
            }
            targets.push({
                action: 'setDictionaryField',
                profileId: owner.profileId,
                index: owner.index,
                expectedEntry: structuredClone(owner.expectedEntry),
                field: 'definitionsCollapsible',
                value,
            });
        }
        if (targets.length === 0) { return; }
        try {
            const results = await this._settingsController.modifyProfileSettings(targets);
            if (results.some(({error, result}) => typeof error !== 'undefined' || (result !== null && typeof result === 'object' && /** @type {{stale?: unknown}} */ (result).stale === true))) {
                await this._settingsController.refresh();
                return;
            }
        } catch (error) {
            if (this._selects === selects && this._settingsController.getOptionsContext().index === optionsContext.index && this._settingsController.getOptionsContext().profileId === optionsContext.profileId) {
                this._updateAllSelect(options);
            }
            throw error;
        }
        // A profile change or options rerender can replace these controls while
        // the mutation is in flight. Never update the new controls with old state.
        if (
            this._settingsController.getOptionsContext().index !== optionsContext.index ||
            this._settingsController.getOptionsContext().profileId !== optionsContext.profileId ||
            this._selects !== selects
        ) {
            return;
        }
        ++this._allSelectRefreshRequest;
        if (this._allSelect !== null) { this._allSelect.value = value; }
        for (const select of selects) {
            select.value = value;
        }
    }

    /**
     * @param {string} value
     * @returns {?import('settings').DictionaryDefinitionsCollapsible}
     */
    _normalizeDictionaryDefinitionsCollapsible(value) {
        switch (value) {
            case 'not-collapsible':
            case 'expanded':
            case 'collapsed':
            case 'force-collapsed':
            case 'force-expanded':
                return value;
            default:
                return null;
        }
    }
}
