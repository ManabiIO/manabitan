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

import {EventDispatcher} from '../../core/event-dispatcher.js';
import {EventListenerCollection} from '../../core/event-listener-collection.js';
import {isObjectNotArray} from '../../core/object-utilities.js';
import {log} from '../../core/log.js';
import {deferPromise, generateId} from '../../core/utilities.js';
import {OptionsUtil} from '../../data/options-util.js';
import {getAllPermissions} from '../../data/permissions-util.js';
import {HtmlTemplateCollection} from '../../dom/html-template-collection.js';
import {publishDictionaryRowOwnership} from './dictionary-row-ownership.js';

/**
 * @augments EventDispatcher<import('settings-controller').Events>
 */
export class SettingsController extends EventDispatcher {
    /**
     * @param {import('../../application.js').Application} application
     */
    constructor(application) {
        super();
        /** @type {import('../../application.js').Application} */
        this._application = application;
        /** @type {WeakMap<import('application').EventArgument<'databaseUpdated'>, Promise<import('dictionary-importer').Summary[]>>} */
        this._catalogReadsByDatabaseUpdate = new WeakMap();
        /** @type {number} */
        this._profileIndex = 0;
        /** @type {string|null} */
        this._profileId = null;
        /** @type {number} */
        this._profileIndexChangeGeneration = 0;
        /** @type {number} */
        this._optionsRevision = 0;
        /** @type {number} */
        this._localModifyRevision = 0;
        /** @type {number} */
        this._pendingSettingsWrites = 0;
        /** @type {string} */
        this._source = generateId(16);
        /** @type {Set<import('settings-controller').PageExitPrevention>} */
        this._pageExitPreventions = new Set();
        /** @type {EventListenerCollection} */
        this._pageExitPreventionEventListeners = new EventListenerCollection();
        /** @type {HtmlTemplateCollection} */
        this._templates = new HtmlTemplateCollection();
        /** @type {import('settings').Options|null} */
        this._preparedOptionsFull = null;
        /** @type {?import('core').TokenObject} */
        this._optionsUpdateToken = null;
        /** @type {number} */
        this._permissionsUpdateGeneration = 0;
    }

    /** @type {import('../../application.js').Application} */
    get application() {
        return this._application;
    }

    /** @type {string} */
    get source() {
        return this._source;
    }

    /** @type {number} */
    get profileIndex() {
        return this._profileIndex;
    }

    set profileIndex(value) {
        if (this._profileIndex === value) { return; }
        this._setProfileIndex(value, true);
    }

    /** @type {number} */
    get profileIndexChangeGeneration() {
        return this._profileIndexChangeGeneration;
    }

    /**
     * Invalidates settings-page work as soon as an authoritative refresh starts,
     * including external replacement which keeps the same profile ID/index.
     * This is a local invalidation counter, not a persisted options version.
     * @type {number}
     */
    get optionsRevision() {
        return this._optionsRevision ?? 0;
    }

    /**
     * Increments whenever this controller dispatches a settings modification,
     * allowing concurrent prefetches to invalidate without altering optionsRevision.
     * @type {number}
     */
    get localModifyRevision() {
        return this._localModifyRevision ?? 0;
    }

    /** @type {boolean} */
    get hasPendingSettingsWrites() {
        return this._pendingSettingsWrites > 0;
    }

    /** */
    refreshProfileIndex() {
        this._setProfileIndex(this._profileIndex, true);
    }

    /** @type {HtmlTemplateCollection} */
    get templates() {
        return this._templates;
    }

    /** */
    async prepare() {
        await this._templates.loadFromFiles(['/templates-settings.html']);
        this._application.on('optionsUpdated', this._onOptionsUpdated.bind(this));
        if (this._canObservePermissionsChanges()) {
            chrome.permissions.onAdded.addListener(this._onPermissionsChanged.bind(this));
            chrome.permissions.onRemoved.addListener(this._onPermissionsChanged.bind(this));
        }
        const optionsFull = await this.getOptionsFull();
        this._preparedOptionsFull = optionsFull;
        const {profiles, profileCurrent} = optionsFull;
        if (profileCurrent >= 0 && profileCurrent < profiles.length) {
            this._profileIndex = profileCurrent;
            this._profileId = this._getUniqueProfileId(profiles[profileCurrent]);
        }
    }

    /** */
    async refresh() {
        await this._onOptionsUpdatedInternal(true);
    }

    /**
     * @returns {Promise<import('settings').ProfileOptions>}
     */
    async getOptions() {
        const optionsContext = this.getOptionsContext();
        return await this._application.api.optionsGet(optionsContext);
    }

    /**
     * @returns {Promise<import('settings').Options>}
     */
    async getOptionsFull() {
        return await this._application.api.optionsGetFull();
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'optionsGetDictionaryVisibility'>>}
     */
    async getOptionsDictionaryVisibility() {
        return await this._application.api.optionsGetDictionaryVisibility();
    }

    /**
     * Returns prepared profile options when available to avoid duplicate startup fetches.
     * @returns {import('settings').ProfileOptions|null}
     */
    getPreparedProfileOptions() {
        const optionsFull = this._preparedOptionsFull;
        if (optionsFull === null) { return null; }
        const profile = this._getProfileById(optionsFull, this._profileId);
        return profile?.options ?? null;
    }

    /**
     * @param {import('settings').Options} value
     */
    async setAllSettings(value) {
        this._optionsRevision = this.optionsRevision + 1;
        const profileIndex = value.profileCurrent;
        ++this._pendingSettingsWrites;
        try {
            await this._application.api.setAllSettings(value, this._source);
        } catch (error) {
            // Rebuild invalidated controls from durable settings after a failed
            // replacement, including a write whose response may have been lost.
            await this._onOptionsUpdatedInternal(true);
            throw error;
        } finally {
            --this._pendingSettingsWrites;
        }
        this._preparedOptionsFull = value;
        const profileId = this._getUniqueProfileId(value.profiles[profileIndex]);
        this._setProfileSelection(profileIndex, profileId, true);
        // An import replaces settings even when the selected profile has the
        // same ID and index. Invalidate in-flight UI reads and refresh all
        // Settings controls because this tab's optionsUpdated is suppressed.
        this._profileIndexChangeGeneration++;
        this.trigger('optionsContextChanged', {});
        await this._onOptionsUpdatedInternal(profileId !== null);
    }

    /**
     * @param {import('settings-modifications').ScopedRead[]} targets
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async getSettings(targets) {
        return await this._getSettings(targets, null);
    }

    /**
     * @param {import('settings-modifications').Read[]} targets
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async getGlobalSettings(targets) {
        return await this._getSettings(targets, {scope: 'global', optionsContext: null});
    }

    /**
     * @param {import('settings-modifications').Read[]} targets
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async getProfileSettings(targets) {
        return await this._getSettings(targets, {scope: 'profile', optionsContext: null});
    }

    /**
     * @param {import('settings-modifications').ScopedModification[]} targets
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async modifySettings(targets) {
        return await this._modifySettings(targets, null);
    }

    /**
     * @param {import('settings-modifications').Modification[]} targets
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async modifyGlobalSettings(targets) {
        return await this._modifySettings(targets, {scope: 'global', optionsContext: null});
    }

    /**
     * @param {import('settings-modifications').Modification[]} targets
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async modifyProfileSettings(targets) {
        return await this._modifySettings(targets, {scope: 'profile', optionsContext: null});
    }

    /**
     * @param {string} path
     * @param {unknown} value
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async setGlobalSetting(path, value) {
        return await this.modifyGlobalSettings([{action: 'set', path, value}]);
    }

    /**
     * @param {string} path
     * @param {unknown} value
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async setProfileSetting(path, value) {
        return await this.modifyProfileSettings([{action: 'set', path, value}]);
    }

    /**
     * @param {import('application').EventArgument<'databaseUpdated'>} [databaseUpdate]
     * @returns {Promise<import('dictionary-importer').Summary[]>}
     */
    async getDictionaryInfo(databaseUpdate) {
        if (typeof databaseUpdate === 'undefined') {
            return await this._application.api.getDictionaryInfo();
        }
        // All Settings listeners for one publication can use the same snapshot.
        // A later publication and reads outside the event fetch fresh metadata.
        let pending = this._catalogReadsByDatabaseUpdate.get(databaseUpdate);
        if (typeof pending === 'undefined') {
            pending = this._application.api.getDictionaryInfo();
            this._catalogReadsByDatabaseUpdate.set(databaseUpdate, pending);
        }
        return structuredClone(await pending);
    }

    /**
     * @param {string} url
     * @returns {Promise<File|null>}
     */
    async downloadDictionaryFromUrl(url) {
        /** @type {import('core').DeferredPromiseDetails<File|null>} */
        const {promise, resolve} = deferPromise();
        if (!this.trigger('downloadDictionaryFromUrl', {url, onDownloadDone: resolve})) { return null; }
        return await promise;
    }

    /**
     * @param {File[]} files
     * @param {import('settings-controller').ProfilesDictionarySettings} profilesDictionarySettings
     * @param {Partial<import('dictionary-importer').ImportDetails>|null} [importDetailsOverrides]
     * @returns {Promise<import('settings-controller').ImportDictionaryDoneResult>}
     */
    async importDictionaryFromFile(files, profilesDictionarySettings, importDetailsOverrides = null) {
        /** @type {import('core').DeferredPromiseDetails<import('settings-controller').ImportDictionaryDoneResult>} */
        const {promise, resolve} = deferPromise();
        const handled = this.trigger('importDictionaryFromFile', {
            files,
            profilesDictionarySettings,
            importDetailsOverrides,
            onImportDone: resolve,
        });
        if (!handled) { return {ok: false, errors: [new Error('Dictionary importer is unavailable')], importedTitles: []}; }
        return await promise;
    }

    /**
     * @param {string} url
     * @param {import('settings-controller').ProfilesDictionarySettings} profilesDictionarySettings
     * @param {Partial<import('dictionary-importer').ImportDetails>|null} [importDetailsOverrides]
     * @returns {Promise<import('settings-controller').ImportDictionaryDoneResult>}
     */
    async importDictionaryFromUrl(url, profilesDictionarySettings, importDetailsOverrides = null) {
        /** @type {import('core').DeferredPromiseDetails<import('settings-controller').ImportDictionaryDoneResult>} */
        const {promise, resolve} = deferPromise();
        const handled = this.trigger('importDictionaryFromUrl', {
            url,
            profilesDictionarySettings,
            importDetailsOverrides,
            onImportDone: resolve,
        });
        if (!handled) { return {ok: false, errors: [new Error('Dictionary importer is unavailable')], importedTitles: []}; }
        return await promise;
    }

    /**
     * @returns {import('settings').OptionsContext2}
     */
    getOptionsContext() {
        return {index: this._profileIndex, profileId: this._profileId};
    }

    /**
     * @returns {import('settings-controller').PageExitPrevention}
     */
    preventPageExit() {
        /** @type {import('settings-controller').PageExitPrevention} */
        // eslint-disable-next-line sonarjs/prefer-object-literal
        const obj = {};
        obj.end = this._endPreventPageExit.bind(this, obj);
        if (this._pageExitPreventionEventListeners.size === 0) {
            this._pageExitPreventionEventListeners.addEventListener(window, 'beforeunload', this._onBeforeUnload.bind(this), false);
        }
        this._pageExitPreventions.add(obj);
        return obj;
    }

    /**
     * @param {string} name
     * @returns {Element}
     */
    instantiateTemplate(name) {
        return this._templates.instantiate(name);
    }

    /**
     * @param {string} name
     * @returns {DocumentFragment}
     */
    instantiateTemplateFragment(name) {
        return this._templates.instantiateFragment(name);
    }

    /**
     * @returns {Promise<import('settings').Options>}
     */
    async getDefaultOptions() {
        const optionsUtil = new OptionsUtil();
        await optionsUtil.prepare();
        return optionsUtil.getDefault();
    }

    // Private

    /**
     * @param {number} value
     * @param {boolean} canUpdateProfileIndex
     */
    _setProfileIndex(value, canUpdateProfileIndex) {
        const profiles = this._preparedOptionsFull?.profiles ?? [];
        const profileId = this._getUniqueProfileId(profiles[value]);
        this._setProfileSelection(value, profileId, true);
        this.trigger('optionsContextChanged', {});
        void this._onOptionsUpdatedInternal(canUpdateProfileIndex);
    }

    /**
     * Update the selected profile after a profile-list operation already identified it by ID.
     * @param {number} index
     * @param {string|null} profileId
     */
    setProfileSelection(index, profileId) {
        this._setProfileSelection(index, profileId, true);
        this.trigger('optionsContextChanged', {});
        void this._onOptionsUpdatedInternal(true);
    }

    /**
     * @param {number} index
     * @param {string|null} profileId
     * @param {boolean} explicit
     */
    _setProfileSelection(index, profileId, explicit) {
        if (explicit && (this._profileIndex !== index || this._profileId !== profileId)) { this._profileIndexChangeGeneration++; }
        this._profileIndex = index;
        this._profileId = profileId;
    }

    /**
     * @param {{source: string}} details
     */
    _onOptionsUpdated({source}) {
        if (source === this._source) { return; }
        void this._onOptionsUpdatedInternal(true);
    }

    /**
     * @param {boolean} canUpdateProfileIndex
     */
    async _onOptionsUpdatedInternal(canUpdateProfileIndex) {
        this._optionsRevision = this.optionsRevision + 1;
        /** @type {import('core').TokenObject} */
        const token = {};
        this._optionsUpdateToken = token;
        const profileIndexChangeGeneration = this._profileIndexChangeGeneration;
        const profileId = this._profileId;
        try {
            const optionsFull = await this.getOptionsFull();
            if (this._optionsUpdateToken !== token || this._profileIndexChangeGeneration !== profileIndexChangeGeneration) { return; }
            this._preparedOptionsFull = optionsFull;
            const matchingProfiles = optionsFull.profiles.flatMap((profile, index) => (profile?.id === profileId && typeof profileId === 'string' ? [{profile, index}] : []));
            if (matchingProfiles.length === 1) {
                const previousIndex = this._profileIndex;
                this._setProfileSelection(matchingProfiles[0].index, profileId, false);
                if (this._profileIndex !== previousIndex) { this.trigger('optionsContextChanged', {}); }
            } else if (canUpdateProfileIndex && optionsFull.profiles.length > 0) {
                const index = optionsFull.profileCurrent >= 0 && optionsFull.profileCurrent < optionsFull.profiles.length ? optionsFull.profileCurrent : 0;
                this._setProfileSelection(index, this._getUniqueProfileId(optionsFull.profiles[index]), false);
                this.trigger('optionsContextChanged', {});
            } else {
                throw new Error('Profile identity changed; reload settings and try again');
            }
            const optionsContext = this.getOptionsContext();
            const selectedProfileId = this._profileId;
            const options = await this.getOptions();
            if (
                this._optionsUpdateToken !== token ||
                this._profileIndexChangeGeneration !== profileIndexChangeGeneration ||
                this.getOptionsContext().index !== optionsContext.index ||
                this._profileId !== selectedProfileId
            ) {
                return;
            }
            this.trigger('optionsChanged', {options, optionsContext});
        } catch (e) {
            if (
                this._optionsUpdateToken !== token ||
                this._profileIndexChangeGeneration !== profileIndexChangeGeneration
            ) {
                return;
            }
            if (canUpdateProfileIndex) {
                const optionsFull = this._preparedOptionsFull;
                if (optionsFull !== null && optionsFull.profiles.length > 0) {
                    const fallbackIndex = optionsFull.profileCurrent >= 0 && optionsFull.profileCurrent < optionsFull.profiles.length ? optionsFull.profileCurrent : 0;
                    const fallbackId = this._getUniqueProfileId(optionsFull.profiles[fallbackIndex]);
                    if (this._profileIndex !== fallbackIndex || this._profileId !== fallbackId) {
                        this._setProfileSelection(fallbackIndex, fallbackId, false);
                        this.trigger('optionsContextChanged', {});
                        void this._onOptionsUpdatedInternal(false).catch(() => {});
                    }
                }
                return;
            }
            throw e;
        }
    }

    /**
     * @param {import('settings-modifications').OptionsScope} target
     */
    _modifyOptionsScope(target) {
        if (target.scope === 'profile' && (target.optionsContext === null || typeof target.optionsContext === 'undefined')) {
            target.optionsContext = this.getOptionsContext();
            if (!Object.hasOwn(target, 'profileId')) { target.profileId = this._profileId; }
        }
    }

    /**
     * @param {import('settings').Options} optionsFull
     * @param {string|null} profileId
     * @returns {import('settings').Profile|null}
     */
    _getProfileById(optionsFull, profileId) {
        if (profileId === null) { return null; }
        const profiles = optionsFull.profiles.filter((profile) => profile.id === profileId);
        return profiles.length === 1 ? profiles[0] : null;
    }

    /**
     * @param {import('settings').Profile|undefined} profile
     * @returns {string|null}
     */
    _getUniqueProfileId(profile) {
        if (typeof profile?.id !== 'string' || profile.id.length === 0) { return null; }
        const profiles = this._preparedOptionsFull?.profiles ?? [];
        return (profiles.filter((item) => item.id === profile.id).length === 1 ? profile.id : null);
    }

    /**
     * @template {boolean} THasScope
     * @param {import('settings-controller').SettingsRead<THasScope>[]} targets
     * @param {import('settings-controller').SettingsExtraFields<THasScope>} extraFields
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async _getSettings(targets, extraFields) {
        const targets2 = targets.map((target) => {
            const target2 = /** @type {import('settings-controller').SettingsRead<true>} */ (Object.assign({}, extraFields, target));
            this._modifyOptionsScope(target2);
            return target2;
        });
        return await this._application.api.getSettings(targets2);
    }

    /**
     * @template {boolean} THasScope
     * @param {import('settings-controller').SettingsModification<THasScope>[]} targets
     * @param {import('settings-controller').SettingsExtraFields<THasScope>} extraFields
     * @returns {Promise<import('settings-controller').ModifyResult[]>}
     */
    async _modifySettings(targets, extraFields) {
        const targets2 = targets.map((target) => {
            const target2 = /** @type {import('settings-controller').SettingsModification<true>} */ (Object.assign({}, extraFields, target));
            this._modifyOptionsScope(target2);
            return target2;
        });
        this._localModifyRevision = this.localModifyRevision + 1;
        ++this._pendingSettingsWrites;
        let results;
        try {
            results = await this._application.api.modifySettings(targets2, this._source);
        } finally {
            --this._pendingSettingsWrites;
        }
        /** @type {Map<string, Record<string, unknown>>} */
        const publishedRows = new Map();
        for (let i = 0; i < targets2.length; ++i) {
            const target = targets2[i];
            const response = results[i];
            if (target.action !== 'setDictionaryField' || response?.error || !isObjectNotArray(response?.result)) { continue; }
            const {dictionaryEntry} = response.result;
            if (!isObjectNotArray(dictionaryEntry)) { continue; }
            const key = JSON.stringify([target.profileId, target.index]);
            const expectedEntry = publishedRows.get(key) ?? target.expectedEntry;
            publishDictionaryRowOwnership(target.profileId, target.index, expectedEntry, dictionaryEntry);
            publishedRows.set(key, dictionaryEntry);
        }
        return results;
    }

    /**
     * @param {BeforeUnloadEvent} e
     * @returns {string|undefined}
     */
    _onBeforeUnload(e) {
        if (this._pageExitPreventions.size === 0) {
            return;
        }

        e.preventDefault();
        e.returnValue = '';
        return '';
    }

    /**
     * @param {import('settings-controller').PageExitPrevention} obj
     */
    _endPreventPageExit(obj) {
        this._pageExitPreventions.delete(obj);
        if (this._pageExitPreventions.size === 0) {
            this._pageExitPreventionEventListeners.removeAllEventListeners();
        }
    }

    /** */
    _onPermissionsChanged() {
        void this._triggerPermissionsChanged().catch((error) => { log.error(error); });
    }

    /** */
    async _triggerPermissionsChanged() {
        const eventName = 'permissionsChanged';
        if (!this.hasListeners(eventName)) { return; }

        const generation = ++this._permissionsUpdateGeneration;
        const permissions = await getAllPermissions();
        if (generation !== this._permissionsUpdateGeneration) { return; }
        this.trigger(eventName, {permissions});
    }

    /**
     * @returns {boolean}
     */
    _canObservePermissionsChanges() {
        return isObjectNotArray(chrome.permissions) && isObjectNotArray(chrome.permissions.onAdded) && isObjectNotArray(chrome.permissions.onRemoved);
    }
}
