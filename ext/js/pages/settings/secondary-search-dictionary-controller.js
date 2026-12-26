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

import {isDictionaryImportBusyError} from '../../core/dictionary-import-busy-error.js';
import {isDictionaryStorageUnavailableError} from '../../core/dictionary-storage-unavailable-error.js';
import {EventListenerCollection} from '../../core/event-listener-collection.js';
import {log} from '../../core/log.js';
import {querySelectorNotNull} from '../../dom/query-selector.js';
import {createDictionaryRowOwnership} from './dictionary-row-ownership.js';

export class SecondarySearchDictionaryController {
    /**
     * @param {import('./settings-controller.js').SettingsController} settingsController
     */
    constructor(settingsController) {
        /** @type {import('./settings-controller.js').SettingsController} */
        this._settingsController = settingsController;
        /** @type {?import('core').TokenObject} */
        this._getDictionaryInfoToken = null;
        /** @type {number} */
        this._optionsRenderRequest = 0;
        /** @type {Map<string, import('dictionary-importer').Summary>} */
        this._dictionaryInfoMap = new Map();
        /** @type {EventListenerCollection} */
        this._eventListeners = new EventListenerCollection();
        /** @type {HTMLElement} */
        this._container = querySelectorNotNull(document, '#secondary-search-dictionary-list');
        /** @type {ReturnType<typeof setTimeout>|null} */
        this._importDatabaseUpdateTimer = null;
    }

    /** */
    async prepare() {
        this._settingsController.application.on('databaseUpdated', (details) => this._onDatabaseUpdatedEvent(details));
        this._settingsController.on('optionsChanged', this._onOptionsChanged.bind(this));
        // Reorder events carry {source}, not the internal database refresh token.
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
        if (this._settingsController.getOptionsContext().index !== optionsContext.index || (this._settingsController.getOptionsContext().profileId ?? null) !== optionsProfileId) { return; }
        ++this._optionsRenderRequest;
        this._eventListeners.removeAllEventListeners();

        const fragment = document.createDocumentFragment();

        const {dictionaries} = options;
        const profileId = optionsProfileId ?? '';
        for (let i = 0, ii = dictionaries.length; i < ii; ++i) {
            const dictionarySettings = dictionaries[i];
            const {name} = dictionarySettings;
            const dictionaryInfo = this._dictionaryInfoMap.get(name);
            if (typeof dictionaryInfo === 'undefined') { continue; }

            const node = /** @type {HTMLElement} */ (this._settingsController.instantiateTemplate('secondary-search-dictionary'));
            fragment.appendChild(node);

            /** @type {HTMLElement} */
            const nameNode = querySelectorNotNull(node, '.dictionary-title');
            nameNode.textContent = name;

            /** @type {HTMLElement} */
            const versionNode = querySelectorNotNull(node, '.dictionary-revision');
            versionNode.textContent = `rev.${dictionaryInfo.revision}`;

            /** @type {HTMLElement} */
            const toggle = querySelectorNotNull(node, '.dictionary-allow-secondary-searches');
            toggle.dataset.setting = `dictionaries[${i}].allowSecondarySearches`;
            createDictionaryRowOwnership(toggle, profileId, i, dictionarySettings, 'secondary');
            this._eventListeners.addEventListener(toggle, 'settingChanged', this._onEnabledChanged.bind(this, node), false);
        }

        const container = /** @type {HTMLElement} */ (this._container);
        container.textContent = '';
        container.appendChild(fragment);
    }

    /**
     * @param {HTMLElement} node
     * @param {import('dom-data-binder').SettingChangedEvent} e
     */
    _onEnabledChanged(node, e) {
        const {detail: {value}} = e;
        node.dataset.enabled = `${value}`;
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
}
