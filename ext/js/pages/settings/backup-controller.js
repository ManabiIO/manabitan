/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2019-2022  Yomichan Authors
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

import {ThemeController} from '../../app/theme-controller.js';
import {clearDiagnosticsLogSnapshot, getDiagnosticsLogSnapshot} from '../../core/diagnostics-reporter.js';
import {parseJson} from '../../core/json.js';
import {log} from '../../core/log.js';
import {isObjectNotArray} from '../../core/object-utilities.js';
import {toError} from '../../core/to-error.js';
import {isLocalhostUrl} from '../../core/utilities.js';
import {OptionsUtil} from '../../data/options-util.js';
import {getAllPermissions} from '../../data/permissions-util.js';
import {querySelectorNotNull} from '../../dom/query-selector.js';
import {DictionaryController} from './dictionary-controller.js';

const STARTUP_DIAGNOSTICS_STORAGE_KEY = 'manabitanStartupDiagnostics';

/**
 * OptionsUtil.update repairs damaged local storage by dropping invalid
 * profiles and creating defaults. A restore must not replace the user's
 * settings with a repaired subset of an unreadable backup.
 * @param {Record<string, unknown>} options
 * @param {number} currentVersion
 * @throws {Error} If the backup cannot be restored without discarding profile data.
 */
function validateBackupOptions(options, currentVersion) {
    const {version, profiles, profileCurrent} = options;
    if (typeof version !== 'undefined' && (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > currentVersion)) {
        throw new Error('Invalid or unsupported settings version in backup');
    }
    if (typeof profiles === 'undefined' && typeof profileCurrent === 'undefined' && isObjectNotArray(options.general) && Object.keys(options.general).length > 0) {
        // Legacy exports stored one profile directly in options.
        return;
    }
    if (!Array.isArray(profiles) || profiles.length === 0) {
        throw new Error('Backup does not contain any settings profiles');
    }
    if (
        (typeof profileCurrent !== 'undefined' || profiles.length > 1) &&
        (typeof profileCurrent !== 'number' || !Number.isInteger(profileCurrent) || profileCurrent < 0 || profileCurrent >= profiles.length)
    ) {
        throw new Error('Invalid default profile in backup');
    }
    for (let i = 0; i < profiles.length; ++i) {
        const profile = /** @type {unknown} */ (profiles[i]);
        if (!isObjectNotArray(profile) || !isObjectNotArray(profile.options) || !isObjectNotArray(profile.options.general) || Object.keys(profile.options.general).length === 0) {
            throw new Error(`Invalid settings for profile ${i + 1} in backup`);
        }
    }
}

export class BackupController {
    /**
     * @param {import('./settings-controller.js').SettingsController} settingsController
     * @param {?import('./modal-controller.js').ModalController} modalController
     */
    constructor(settingsController, modalController) {
        /** @type {import('./settings-controller.js').SettingsController} */
        this._settingsController = settingsController;
        /** @type {?import('./modal-controller.js').ModalController} */
        this._modalController = modalController;
        /** @type {?import('core').TokenObject} */
        this._settingsExportToken = null;
        /** @type {?() => void} */
        this._settingsExportRevoke = null;
        /** @type {number} */
        this._currentVersion = 0;
        /** @type {?import('./modal.js').Modal} */
        this._settingsResetModal = null;
        /** @type {?import('./modal.js').Modal} */
        this._settingsImportErrorModal = null;
        /** @type {?import('./modal.js').Modal} */
        this._settingsImportWarningModal = null;
        /** @type {?OptionsUtil} */
        this._optionsUtil = null;
        /** @type {?Promise<void>} */
        this._settingsReplacementTail = null;

        try {
            this._optionsUtil = new OptionsUtil();
        } catch (e) {
            // NOP
        }

        /** @type {ThemeController} */
        this._themeController = new ThemeController(document.documentElement);
    }

    /** */
    async prepare() {
        if (this._optionsUtil !== null) {
            await this._optionsUtil.prepare();
        }

        if (this._modalController !== null) {
            this._settingsResetModal = this._modalController.getModal('settings-reset');
            this._settingsImportErrorModal = this._modalController.getModal('settings-import-error');
            this._settingsImportWarningModal = this._modalController.getModal('settings-import-warning');
        }

        const exportButton = document.querySelector('#settings-export-button');
        if (exportButton !== null) {
            // Export is also available on the info page, which has no settings modals.
            const errorMessage = document.createElement('div');
            errorMessage.className = 'danger-text';
            errorMessage.setAttribute('role', 'alert');
            exportButton.after(errorMessage);
            exportButton.addEventListener('click', () => {
                void this._onSettingsExportClick(errorMessage).catch((error) => log.error(error));
            });
        }
        this._addNodeEventListener('#settings-import-button', 'click', this._onSettingsImportClick.bind(this), false);
        this._addNodeEventListener('#settings-import-file', 'change', this._onSettingsImportFileChange.bind(this), false);
        this._addNodeEventListener('#settings-reset-button', 'click', this._onSettingsResetClick.bind(this), false);
        this._addNodeEventListener('#settings-reset-confirm-button', 'click', this._onSettingsResetConfirmClick.bind(this), false);

        this._addNodeEventListener('#diagnostics-copy-button', 'click', this._onDiagnosticsCopyClick.bind(this), false);
        this._addNodeEventListener('#diagnostics-download-button', 'click', this._onDiagnosticsDownloadClick.bind(this), false);
        this._addNodeEventListener('#diagnostics-clear-button', 'click', this._onDiagnosticsClearClick.bind(this), false);
    }

    // Private

    /**
     * @param {string} selector
     * @param {string} eventName
     * @param {(event: Event) => void} callback
     * @param {boolean} capture
     */
    _addNodeEventListener(selector, eventName, callback, capture) {
        const node = document.querySelector(selector);
        if (node === null) { return; }

        node.addEventListener(eventName, callback, capture);
    }

    /**
     * @param {Date} date
     * @param {string} dateSeparator
     * @param {string} dateTimeSeparator
     * @param {string} timeSeparator
     * @param {number} resolution
     * @returns {string}
     */
    _getSettingsExportDateString(date, dateSeparator, dateTimeSeparator, timeSeparator, resolution) {
        const values = [
            date.getUTCFullYear().toString(),
            dateSeparator,
            (date.getUTCMonth() + 1).toString().padStart(2, '0'),
            dateSeparator,
            date.getUTCDate().toString().padStart(2, '0'),
            dateTimeSeparator,
            date.getUTCHours().toString().padStart(2, '0'),
            timeSeparator,
            date.getUTCMinutes().toString().padStart(2, '0'),
            timeSeparator,
            date.getUTCSeconds().toString().padStart(2, '0'),
        ];
        return values.slice(0, resolution * 2 - 1).join('');
    }

    /**
     * @param {Date} date
     * @returns {Promise<import('backup-controller').BackupData>}
     */
    async _getSettingsExportData(date) {
        const optionsFull = structuredClone(await this._settingsController.getOptionsFull());
        const environment = await this._settingsController.application.api.getEnvironmentInfo();
        const fieldTemplatesDefault = await this._settingsController.application.api.getDefaultAnkiFieldTemplates();
        const permissions = await getAllPermissions();

        // Format options
        for (const {options} of optionsFull.profiles) {
            if (options.anki.fieldTemplates === fieldTemplatesDefault) {
                options.anki.fieldTemplates = null;
            }
        }

        return {
            version: this._currentVersion,
            date: this._getSettingsExportDateString(date, '-', ' ', ':', 6),
            url: chrome.runtime.getURL('/'),
            manifest: chrome.runtime.getManifest(),
            environment,
            userAgent: navigator.userAgent,
            permissions,
            options: optionsFull,
        };
    }

    /**
     * @param {Blob} blob
     * @param {string} fileName
     */
    _saveBlob(blob, fileName) {
        if (
            typeof navigator === 'object' && navigator !== null &&
            // @ts-expect-error - call for legacy Edge
            typeof navigator.msSaveBlob === 'function' &&
            // @ts-expect-error - call for legacy Edge
            navigator.msSaveBlob(blob)
        ) {
            return;
        }

        const blobUrl = URL.createObjectURL(blob);

        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = fileName;
        a.rel = 'noopener';
        a.target = '_blank';

        const revoke = () => {
            URL.revokeObjectURL(blobUrl);
            a.href = '';
            this._settingsExportRevoke = null;
        };
        this._settingsExportRevoke = revoke;

        a.dispatchEvent(new MouseEvent('click'));
        setTimeout(revoke, 60000);
    }

    /**
     * @param {string} message
     * @param {boolean} [isError]
     */
    _setDiagnosticsExportStatus(message, isError = false) {
        const node = document.querySelector('#diagnostics-export-status');
        if (!(node instanceof HTMLElement)) { return; }
        node.textContent = message;
        node.style.color = isError ? '#8B0000' : '';
    }

    /**
     * @param {string[]|string} keys
     * @returns {Promise<Record<string, unknown>>}
     */
    async _storageLocalGet(keys) {
        const localStorageArea = chrome.storage?.local;
        if (!isObjectNotArray(localStorageArea) || typeof localStorageArea.get !== 'function') {
            return {};
        }
        return await new Promise((resolve, reject) => {
            localStorageArea.get(keys, (result) => {
                const runtimeError = chrome.runtime.lastError;
                if (runtimeError) {
                    reject(new Error(runtimeError.message || 'storage.local.get failed'));
                    return;
                }
                resolve(/** @type {Record<string, unknown>} */ (result || {}));
            });
        });
    }

    /**
     * @param {Date} date
     * @returns {Promise<Record<string, unknown>>}
     */
    async _getDiagnosticsExportData(date) {
        let environment = null;
        try {
            environment = await this._settingsController.application.api.getEnvironmentInfo();
        } catch (e) {
            environment = {error: toError(e).message};
        }

        let dictionaryInfo = null;
        try {
            dictionaryInfo = await this._settingsController.application.api.getDictionaryInfo();
        } catch (e) {
            dictionaryInfo = {error: toError(e).message};
        }

        const storageSnapshot = await this._storageLocalGet([STARTUP_DIAGNOSTICS_STORAGE_KEY]);
        const startupDiagnostics = Reflect.get(storageSnapshot, STARTUP_DIAGNOSTICS_STORAGE_KEY) ?? null;
        const diagnosticsLogSnapshot = await getDiagnosticsLogSnapshot();

        return {
            schemaVersion: 1,
            date: this._getSettingsExportDateString(date, '-', ' ', ':', 6),
            url: chrome.runtime.getURL('/'),
            manifest: chrome.runtime.getManifest(),
            userAgent: navigator.userAgent,
            environment,
            dictionaryInfo,
            startupDiagnostics,
            diagnostics: diagnosticsLogSnapshot,
        };
    }

    /**
     * @returns {Promise<void>}
     */
    async _onDiagnosticsCopyClick() {
        const date = new Date(Date.now());
        try {
            const data = await this._getDiagnosticsExportData(date);
            const content = JSON.stringify(data, null, 2);
            if (!isObjectNotArray(navigator) || !isObjectNotArray(navigator.clipboard) || typeof navigator.clipboard.writeText !== 'function') {
                throw new Error('Clipboard API unavailable; use Download Diagnostics instead.');
            }
            await navigator.clipboard.writeText(content);
            const entryCount = (
                typeof data.diagnostics === 'object' &&
                data.diagnostics !== null &&
                typeof Reflect.get(data.diagnostics, 'entryCount') === 'number'
            ) ?
                /** @type {number} */ (Reflect.get(data.diagnostics, 'entryCount')) :
                0;
            this._setDiagnosticsExportStatus(`Copied diagnostics JSON to clipboard (${String(entryCount)} log entries).`);
        } catch (e) {
            const message = toError(e).message;
            log.error(e);
            this._setDiagnosticsExportStatus(`Copy failed: ${message}`, true);
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _onDiagnosticsDownloadClick() {
        const date = new Date(Date.now());
        try {
            const data = await this._getDiagnosticsExportData(date);
            const fileName = `manabitan-diagnostics-${this._getSettingsExportDateString(date, '-', '-', '-', 6)}.json`;
            const blob = new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'});
            this._saveBlob(blob, fileName);
            const entryCount = (
                typeof data.diagnostics === 'object' &&
                data.diagnostics !== null &&
                typeof Reflect.get(data.diagnostics, 'entryCount') === 'number'
            ) ?
                /** @type {number} */ (Reflect.get(data.diagnostics, 'entryCount')) :
                0;
            this._setDiagnosticsExportStatus(`Downloaded ${fileName} (${String(entryCount)} log entries).`);
        } catch (e) {
            const message = toError(e).message;
            log.error(e);
            this._setDiagnosticsExportStatus(`Download failed: ${message}`, true);
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _onDiagnosticsClearClick() {
        try {
            await clearDiagnosticsLogSnapshot();
            this._setDiagnosticsExportStatus('Cleared local diagnostics log history.');
        } catch (e) {
            const message = toError(e).message;
            log.error(e);
            this._setDiagnosticsExportStatus(`Clear failed: ${message}`, true);
        }
    }

    /**
     * @param {HTMLElement} [errorMessage]
     */
    async _onSettingsExportClick(errorMessage) {
        /** @type {?import('core').TokenObject} */
        const token = {};
        this._settingsExportToken = token;
        try {
            if (errorMessage) { errorMessage.textContent = ''; }
            if (this._settingsExportRevoke !== null) {
                this._settingsExportRevoke();
                this._settingsExportRevoke = null;
            }

            const date = new Date(Date.now());
            const data = await this._getSettingsExportData(date);
            if (this._settingsExportToken !== token) {
                // A new export has been started
                return;
            }

            const fileName = `yomitan-settings-${this._getSettingsExportDateString(date, '-', '-', '-', 6)}.json`;
            const blob = new Blob([JSON.stringify(data, null, 4)], {type: 'application/json'});
            this._saveBlob(blob, fileName);
        } catch (error) {
            if (this._settingsExportToken !== token) { return; }
            if (errorMessage) { errorMessage.textContent = `Settings export failed: ${toError(error).message}`; }
            throw error;
        } finally {
            if (this._settingsExportToken === token) {
                this._settingsExportToken = null;
            }
        }
    }

    /**
     * @param {File} file
     * @returns {Promise<ArrayBuffer>}
     */
    _readFileArrayBuffer(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(/** @type {ArrayBuffer} */ (reader.result));
            reader.onerror = () => reject(reader.error);
            reader.onabort = () => reject(new Error('Settings file read was cancelled'));
            reader.readAsArrayBuffer(file);
        });
    }

    // Importing

    /**
     * @param {import('settings').Options} optionsFull
     */
    async _settingsImportSetOptionsFull(optionsFull) {
        await this._settingsController.setAllSettings(optionsFull);
    }

    /**
     * Serialize full settings replacements so concurrent imports and resets
     * cannot persist stale snapshots over a later user action.
     * @param {() => Promise<void>} callback
     * @returns {Promise<void>}
     */
    _runSettingsReplacement(callback) {
        const previous = this._settingsReplacementTail ?? Promise.resolve();
        const operation = previous.then(callback);
        const tail = operation.catch(() => {});
        this._settingsReplacementTail = tail;
        void tail.then(() => {
            if (this._settingsReplacementTail === tail) {
                this._settingsReplacementTail = null;
            }
        });
        return operation;
    }

    /**
     * @param {Error} error
     */
    _showSettingsImportError(error) {
        log.error(error);
        /** @type {HTMLElement} */
        const element = querySelectorNotNull(document, '#settings-import-error-message');
        element.textContent = `${error}`;
        if (this._settingsImportErrorModal !== null) {
            this._settingsImportErrorModal.setVisible(true);
        }
    }

    /**
     * @param {Set<string>} warnings
     * @returns {Promise<import('backup-controller').ShowSettingsImportWarningsResult>}
     */
    async _showSettingsImportWarnings(warnings) {
        const modal = this._settingsImportWarningModal;
        if (modal === null) { return {result: false}; }
        const buttons = /** @type {NodeListOf<HTMLElement>} */ (modal.node.querySelectorAll('.settings-import-warning-import-button'));
        const messageContainer = modal.node.querySelector('#settings-import-warning-message');
        if (buttons.length === 0 || messageContainer === null) {
            return {result: false};
        }

        // Set message
        const fragment = document.createDocumentFragment();
        for (const warning of warnings) {
            const node = document.createElement('li');
            node.textContent = `${warning}`;
            fragment.appendChild(node);
        }
        messageContainer.textContent = '';
        messageContainer.appendChild(fragment);

        // Show modal
        modal.setVisible(true);
        // Focus and modal visibility listeners can synchronously dismiss it.
        if (!modal.isVisible()) { return {result: false}; }

        // Wait for modal to close
        return new Promise((resolve) => {
            /**
             * @param {MouseEvent} e
             */
            const onButtonClick = (e) => {
                const element = /** @type {HTMLElement} */ (e.currentTarget);
                e.preventDefault();
                // visibilityChanged is delivered by MutationObserver. A click
                // in the same turn as cancellation must not approve a restore.
                if (!modal.isVisible()) {
                    complete({result: false});
                    return;
                }
                complete({
                    result: true,
                    sanitize: element.dataset.importSanitize === 'true',
                });
                modal.setVisible(false);
            };
            /**
             * @param {import('panel-element').EventArgument<'visibilityChanged'>} details
             */
            const onModalVisibilityChanged = ({visible}) => {
                if (visible) { return; }
                complete({result: false});
            };

            let completed = false;
            /**
             * @param {import('backup-controller').ShowSettingsImportWarningsResult} result
             */
            const complete = (result) => {
                if (completed) { return; }
                completed = true;

                modal.off('visibilityChanged', onModalVisibilityChanged);
                for (const button of buttons) {
                    button.removeEventListener('click', onButtonClick, false);
                }

                resolve(result);
            };

            // Hook events
            modal.on('visibilityChanged', onModalVisibilityChanged);
            for (const button of buttons) {
                button.addEventListener('click', onButtonClick, false);
            }
        });
    }

    /**
     * @param {import('settings').ProfileOptions} options
     * @param {boolean} dryRun
     * @returns {string[]}
     */
    _settingsImportSanitizeProfileOptions(options, dryRun) {
        const warnings = [];

        const anki = options.anki;
        if (isObjectNotArray(anki)) {
            const fieldTemplates = anki.fieldTemplates;
            if (typeof fieldTemplates === 'string') {
                warnings.push('anki.fieldTemplates contains a non-default value');
                if (!dryRun) {
                    anki.fieldTemplates = null;
                }
            }
            const server = anki.server;
            if (typeof server === 'string' && server.length > 0 && !isLocalhostUrl(server)) {
                warnings.push('anki.server uses a non-localhost URL');
                if (!dryRun) {
                    anki.server = 'http://127.0.0.1:8765';
                }
            }
        }

        const audio = options.audio;
        if (isObjectNotArray(audio)) {
            const sources = audio.sources;
            if (Array.isArray(sources)) {
                for (let i = 0, ii = sources.length; i < ii; ++i) {
                    const source = sources[i];
                    if (!isObjectNotArray(source)) { continue; }
                    const {url} = source;
                    if (typeof url === 'string' && url.length > 0 && !isLocalhostUrl(url)) {
                        warnings.push(`audio.sources[${i}].url uses a non-localhost URL`);
                        if (!dryRun) {
                            sources[i].url = '';
                        }
                    }
                }
            }
        }

        return warnings;
    }

    /**
     * @param {import('settings').Options} optionsFull
     * @param {boolean} dryRun
     * @returns {Set<string>}
     */
    _settingsImportSanitizeOptions(optionsFull, dryRun) {
        const warnings = new Set();

        const profiles = optionsFull.profiles;
        if (Array.isArray(profiles)) {
            for (const profile of profiles) {
                if (!isObjectNotArray(profile)) { continue; }
                const options = profile.options;
                if (!isObjectNotArray(options)) { continue; }

                const warnings2 = this._settingsImportSanitizeProfileOptions(options, dryRun);
                for (const warning of warnings2) {
                    warnings.add(warning);
                }
            }
        }

        return warnings;
    }

    /**
     * @param {File} file
     */
    async _importSettingsFile(file) {
        if (this._optionsUtil === null) { throw new Error('OptionsUtil invalid'); }

        const revision = this._settingsController.optionsRevision;
        // Replacement characters could silently change valid JSON string values.
        const dataString = new TextDecoder('utf-8', {fatal: true}).decode(await this._readFileArrayBuffer(file));
        /** @type {import('backup-controller').BackupData} */
        const data = parseJson(dataString);

        // Type check
        if (!isObjectNotArray(data)) {
            throw new Error(`Invalid data type: ${typeof data}`);
        }

        // Version check
        const version = data.version;
        if (!(
            typeof version === 'number' &&
            Number.isFinite(version) &&
            version === Math.floor(version)
        )) {
            throw new Error(`Invalid version: ${version}`);
        }

        if (!(
            version >= 0 &&
            version <= this._currentVersion
        )) {
            throw new Error(`Unsupported version: ${version}`);
        }

        // Verify options exists
        let optionsFull = data.options;
        if (!isObjectNotArray(optionsFull)) {
            throw new Error(`Invalid options type: ${typeof optionsFull}`);
        }
        validateBackupOptions(optionsFull, this._optionsUtil.getDefault().version);

        // Upgrade options
        optionsFull = await this._optionsUtil.update(optionsFull);

        // Check for warnings
        const sanitizationWarnings = this._settingsImportSanitizeOptions(optionsFull, true);

        // Show sanitization warnings
        if (sanitizationWarnings.size > 0) {
            const {result, sanitize} = await this._showSettingsImportWarnings(sanitizationWarnings);
            if (!result) { return; }

            if (sanitize !== false) {
                this._settingsImportSanitizeOptions(optionsFull, false);
            }
        }

        // Update dictionaries
        await DictionaryController.ensureDictionarySettings(this._settingsController, void 0, optionsFull, false, false);

        // A second tab can replace all profiles while the warning is open.
        if (revision !== this._settingsController.optionsRevision) {
            throw new Error('Settings changed while the backup was being imported. Please review them and try again.');
        }
        await this._settingsImportSetOptionsFull(optionsFull);
    }

    /** */
    _onSettingsImportClick() {
        /** @type {HTMLElement} */
        const element = querySelectorNotNull(document, '#settings-import-file');
        element.click();
    }

    /**
     * @param {Event} e
     */
    async _onSettingsImportFileChange(e) {
        const element = /** @type {HTMLInputElement} */ (e.currentTarget);
        const files = element.files;
        if (files === null || files.length === 0) { return; }

        const file = files[0];
        element.value = '';
        try {
            await this._runSettingsReplacement(async () => await this._importSettingsFile(file));
        } catch (error) {
            this._showSettingsImportError(toError(error));
        }
    }

    // Resetting

    /** */
    _onSettingsResetClick() {
        if (this._settingsResetModal === null) { return; }
        this._settingsResetModal.setVisible(true);
    }

    /** */
    async _onSettingsResetConfirmClick() {
        if (!this._settingsResetModal?.isVisible()) { return; }
        this._settingsResetModal.setVisible(false);

        await this._runSettingsReplacement(async () => {
            let optionsFull;
            try {
                if (this._optionsUtil === null) { throw new Error('OptionsUtil invalid'); }
                const revision = this._settingsController.optionsRevision;
                optionsFull = this._optionsUtil.getDefault();

                // Update dictionaries
                await DictionaryController.ensureDictionarySettings(this._settingsController, void 0, optionsFull, false, false);

                if (revision !== this._settingsController.optionsRevision) {
                    throw new Error('Settings changed while the reset was being prepared. Please review them and try again.');
                }
                await this._settingsImportSetOptionsFull(optionsFull);
            } catch (e) {
                this._showSettingsImportError(toError(e));
                return;
            }

            // Update display theme only after the replacement settings are persisted.
            this._themeController.theme = optionsFull.profiles[optionsFull.profileCurrent].options.general.popupTheme;
            this._themeController.themePreset = optionsFull.profiles[optionsFull.profileCurrent].options.general.popupThemePreset;
            this._themeController.prepare();
            this._themeController.siteOverride = true;
            this._themeController.updateTheme();
        });
    }
}
