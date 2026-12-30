/*
 * Copyright (C) 2023-2025  Yomitan Authors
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

import {DictionaryImportOwnerClient} from './dictionary-import-owner-client.js';
import {ExtensionError} from '../core/extension-error.js';
import {createFirefoxBackendPort} from './firefox-backend-port.js';

const pmTransportTimeoutMs = 10_000;
const apiInvokeTimeoutMs = 30_000;
const apiInvokeExtendedTimeoutMs = 180_000;
const dictionaryRuntimeImportInactivityTimeoutMs = 150_000;

/**
 * @param {number} delayMs
 * @returns {Promise<void>}
 */
function sleep(delayMs) {
    return new Promise((resolve) => {
        globalThis.setTimeout(resolve, delayMs);
    });
}

/**
 * @param {number|ReturnType<typeof globalThis.setTimeout>} timeoutId
 * @param {() => void} onTimeout
 * @returns {number|ReturnType<typeof globalThis.setTimeout>}
 */
function resetDictionaryRuntimeImportInactivityTimeout(timeoutId, onTimeout) {
    globalThis.clearTimeout(timeoutId);
    return globalThis.setTimeout(onTimeout, dictionaryRuntimeImportInactivityTimeoutMs);
}

/**
 * @param {{settled: boolean, timeoutId: number|ReturnType<typeof globalThis.setTimeout>}} state
 * @param {Set<(error: Error) => void>} shutdownRejectors
 * @param {(error: Error) => void} shutdownReject
 * @param {MessagePort} responsePort
 * @returns {boolean}
 */
function finalizeDictionaryRuntimeImportResponse(state, shutdownRejectors, shutdownReject, responsePort) {
    if (state.settled) { return false; }
    state.settled = true;
    shutdownRejectors.delete(shutdownReject);
    globalThis.clearTimeout(state.timeoutId);
    try {
        responsePort.close();
    } catch (_) {
        // The response itself is already available; a torn-down port must not strand it.
    }
    return true;
}

/**
 * @param {Set<(error: Error) => void>} shutdownRejectors
 * @param {MessagePort} responsePort
 * @param {(reason?: unknown) => void} reject
 * @returns {{state: {settled: boolean, timeoutId: number|ReturnType<typeof globalThis.setTimeout>}, shutdownReject: (error: Error) => void}}
 */
function createDictionaryRuntimeImportRejectionState(shutdownRejectors, responsePort, reject) {
    const state = {
        settled: false,
        /** @type {number|ReturnType<typeof globalThis.setTimeout>} */
        timeoutId: 0,
    };
    /**
     * @param {Error} error
     */
    const shutdownReject = (error) => {
        if (!finalizeDictionaryRuntimeImportResponse(state, shutdownRejectors, shutdownReject, responsePort)) { return; }
        reject(error);
    };
    shutdownRejectors.add(shutdownReject);
    return {state, shutdownReject};
}

/**
 * @param {Set<(error: Error) => void>} shutdownRejectors
 * @param {MessagePort} responsePort
 * @param {(value: unknown) => void} resolve
 * @param {(reason?: unknown) => void} reject
 * @param {?import('dictionary-worker').ImportProgressCallback} onProgress
 * @param {string} label
 * @returns {(error: Error) => void}
 */
function configureDictionaryRuntimeImportResponse(shutdownRejectors, responsePort, resolve, reject, onProgress, label) {
    const {state, shutdownReject} = createDictionaryRuntimeImportRejectionState(shutdownRejectors, responsePort, (error) => {
        if (error instanceof Error && error.name === 'DictionaryImportSessionError') {
            reject(error);
            return;
        }
        const transportError = new Error(error instanceof Error ? error.message : 'Dictionary runtime import transport failed');
        transportError.name = 'DictionaryImportTransportError';
        transportError.cause = error;
        reject(transportError);
    });
    const resetInactivityTimeout = () => {
        state.timeoutId = resetDictionaryRuntimeImportInactivityTimeout(state.timeoutId, () => {
            shutdownReject(new Error(`${label} response was inactive for ${String(dictionaryRuntimeImportInactivityTimeoutMs)}ms`));
        });
    };
    resetInactivityTimeout();
    responsePort.onmessage = (event) => {
        if (state.settled) { return; }
        try {
            const eventData = /** @type {unknown} */ (event.data);
            const data = (
                typeof eventData === 'object' && eventData !== null && !Array.isArray(eventData)
            ) ?
                /** @type {{type?: string, progress?: unknown, result?: unknown, error?: import('core').SerializedError}} */ (eventData) :
                null;
            switch (data?.type) {
                case 'progress':
                    resetInactivityTimeout();
                    try {
                        onProgress?.(/** @type {import('dictionary-importer').ProgressData} */ (data.progress));
                    } catch (_) {
                        // A UI observer does not own the live backend mutation.
                    }
                    return;
                case 'complete':
                    if (data.result && typeof data.result === 'object' && !Array.isArray(data.result)) {
                        const result = /** @type {{errors?: unknown[]}} */ (data.result);
                        if (Array.isArray(result.errors)) {
                            result.errors = result.errors.map((error) => {
                                if (error && typeof error === 'object' && !Array.isArray(error)) {
                                    return ExtensionError.deserialize(/** @type {import('core').SerializedError} */ (error));
                                }
                                return error;
                            });
                        }
                    }
                    if (!finalizeDictionaryRuntimeImportResponse(state, shutdownRejectors, shutdownReject, responsePort)) { return; }
                    resolve(data.result ?? null);
                    return;
                case 'error': {
                    const error = ExtensionError.deserialize(data.error ?? {name: 'Error', message: `${label} failed`, stack: ''});
                    if (!finalizeDictionaryRuntimeImportResponse(state, shutdownRejectors, shutdownReject, responsePort)) { return; }
                    reject(error);
                    return;
                }
                default:
                    return;
            }
        } catch (error) {
            // Decode before releasing ownership so a malformed terminal reply
            // can reconcile durable status instead of stranding the import.
            shutdownReject(error instanceof Error ? error : new Error('Invalid dictionary import response', {cause: error}));
        }
    };
    responsePort.onmessageerror = () => {
        shutdownReject(new Error(`${label} response channel failed`));
    };
    return shutdownReject;
}

export class API {
    /**
     * @param {import('../extension/web-extension.js').WebExtension} webExtension
     * @param {Worker?} mediaDrawingWorker
     * @param {MessagePort?} backendPort
     */
    constructor(webExtension, mediaDrawingWorker = null, backendPort = null) {
        /** @type {import('../extension/web-extension.js').WebExtension} */
        this._webExtension = webExtension;

        /** @type {Worker?} */
        this._mediaDrawingWorker = null;
        /** @type {number} */
        this._mediaDrawingWorkerGeneration = 0;
        /** @type {boolean} */
        this._mediaDrawingWorkerConnected = false;
        /** @type {Promise<void>|null} */
        this._mediaDrawingWorkerConnectPromise = null;
        /** @type {number} */
        this._mediaDrawingWorkerConnectGeneration = 0;
        this.setMediaDrawingWorker(mediaDrawingWorker);

        /** @type {MessagePort?} */
        this._backendPort = null;
        /** @type {Promise<void>|null} */
        this._backendReconnectPromise = null;
        /** @type {boolean} */
        this._runtimeConnectionsShutdown = false;
        /** @type {Set<(error: Error) => void>} */
        this._shutdownRejectors = new Set();
        /** @type {DictionaryImportOwnerClient} */
        this._dictionaryImportOwnerClient = new DictionaryImportOwnerClient();
        /** @type {Map<string, {active: boolean}>} */
        this._dictionaryImportOwnerSessions = new Map();
        this._setBackendPort(backendPort);
    }

    /**
     * @param {Worker|null} mediaDrawingWorker
     * @returns {void}
     */
    setMediaDrawingWorker(mediaDrawingWorker) {
        this._mediaDrawingWorkerGeneration += 1;
        this._mediaDrawingWorker = mediaDrawingWorker;
        this._mediaDrawingWorkerConnected = false;
        this._mediaDrawingWorkerConnectPromise = null;
        this._mediaDrawingWorkerConnectGeneration = this._mediaDrawingWorkerGeneration;
        const generation = this._mediaDrawingWorkerGeneration;
        if (this._mediaDrawingWorker !== null && typeof this._mediaDrawingWorker.addEventListener === 'function') {
            this._mediaDrawingWorker.addEventListener('message', (event) => {
                if (generation !== this._mediaDrawingWorkerGeneration || this._mediaDrawingWorker !== mediaDrawingWorker) { return; }
                const data = /** @type {unknown} */ (event.data);
                if (!(typeof data === 'object' && data !== null && !Array.isArray(data))) { return; }
                if (Reflect.get(data, 'action') !== 'mediaDrawingWorkerDatabasePortClosed') { return; }
                this._mediaDrawingWorkerConnected = false;
            });
        }
    }

    /**
     * @returns {void}
     */
    shutdownRuntimeConnections() {
        this._runtimeConnectionsShutdown = true;
        this._dictionaryImportOwnerSessions.clear();
        this._dictionaryImportOwnerClient.closeAll();
        const error = new Error('Runtime connections have been shut down. Refresh the page to reconnect.');
        for (const reject of this._shutdownRejectors) {
            reject(error);
        }
        this._shutdownRejectors.clear();
        this.setMediaDrawingWorker(null);
        this._backendReconnectPromise = null;
        this._setBackendPort(null);
    }

    /**
     * @param {import('api').ApiParam<'optionsGet', 'optionsContext'>} optionsContext
     * @returns {Promise<import('api').ApiReturn<'optionsGet'>>}
     */
    optionsGet(optionsContext) {
        return this._invoke('optionsGet', {optionsContext});
    }

    /**
     * @param {import('api').ApiParam<'optionsGetProfile', 'optionsContext'>} optionsContext
     * @returns {Promise<import('api').ApiReturn<'optionsGetProfile'>>}
     */
    optionsGetProfile(optionsContext) {
        return this._invoke('optionsGetProfile', {optionsContext});
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'optionsGetFull'>>}
     */
    optionsGetFull() {
        return this._invoke('optionsGetFull', void 0);
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'optionsGetDictionaryVisibility'>>}
     */
    optionsGetDictionaryVisibility() {
        return this._invoke('optionsGetDictionaryVisibility', void 0);
    }

    /**
     * @param {import('api').ApiParam<'termsFind', 'text'>} text
     * @param {import('api').ApiParam<'termsFind', 'details'>} details
     * @param {import('api').ApiParam<'termsFind', 'optionsContext'>} optionsContext
     * @returns {Promise<import('api').ApiReturn<'termsFind'>>}
     */
    termsFind(text, details, optionsContext) {
        return this._invoke('termsFind', {text, details, optionsContext});
    }

    /**
     * @param {import('api').ApiParam<'parseText', 'text'>} text
     * @param {import('api').ApiParam<'parseText', 'optionsContext'>} optionsContext
     * @param {import('api').ApiParam<'parseText', 'scanLength'>} scanLength
     * @param {import('api').ApiParam<'parseText', 'useInternalParser'>} useInternalParser
     * @param {import('api').ApiParam<'parseText', 'useMecabParser'>} useMecabParser
     * @param {import('api').ApiParam<'parseText', 'useAllFrequencyDictionaries'>} useAllFrequencyDictionaries
     * @returns {Promise<import('api').ApiReturn<'parseText'>>}
     */
    parseText(text, optionsContext, scanLength, useInternalParser, useMecabParser, useAllFrequencyDictionaries) {
        return this._invoke('parseText', {text, optionsContext, scanLength, useInternalParser, useMecabParser, useAllFrequencyDictionaries});
    }

    /**
     * @param {import('api').ApiParam<'kanjiFind', 'text'>} text
     * @param {import('api').ApiParam<'kanjiFind', 'optionsContext'>} optionsContext
     * @returns {Promise<import('api').ApiReturn<'kanjiFind'>>}
     */
    kanjiFind(text, optionsContext) {
        return this._invoke('kanjiFind', {text, optionsContext});
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'isAnkiConnected'>>}
     */
    isAnkiConnected() {
        return this._invoke('isAnkiConnected', void 0);
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'getAnkiConnectVersion'>>}
     */
    getAnkiConnectVersion() {
        return this._invoke('getAnkiConnectVersion', void 0);
    }

    /**
     * @param {import('api').ApiParam<'addAnkiNote', 'note'>} note
     * @param {string} ankiConnectionIdentity
     * @returns {Promise<import('api').ApiReturn<'addAnkiNote'>>}
     */
    addAnkiNote(note, ankiConnectionIdentity) {
        return this._invoke('addAnkiNote', {note, ankiConnectionIdentity});
    }

    /**
     * @param {import('api').ApiParam<'updateAnkiNote', 'noteWithId'>} noteWithId
     * @param {string} ankiConnectionIdentity
     * @returns {Promise<import('api').ApiReturn<'updateAnkiNote'>>}
     */
    updateAnkiNote(noteWithId, ankiConnectionIdentity) {
        return this._invoke('updateAnkiNote', {noteWithId, ankiConnectionIdentity});
    }

    /**
     * @param {import('api').ApiParam<'getAnkiNotesInfo', 'noteIds'>} noteIds
     * @param {string} [ankiConnectionIdentity]
     * @returns {Promise<import('api').ApiReturn<'getAnkiNotesInfo'>>}
     */
    getAnkiNotesInfo(noteIds, ankiConnectionIdentity) {
        return this._invoke('getAnkiNotesInfo', {noteIds, ankiConnectionIdentity});
    }

    /**
     * @param {import('api').ApiParam<'getAnkiNoteInfo', 'notes'>} notes
     * @param {import('api').ApiParam<'getAnkiNoteInfo', 'fetchAdditionalInfo'>} fetchAdditionalInfo
     * @param {import('api').ApiParam<'getAnkiNoteInfo', 'fetchDuplicateNoteIds'>} [fetchDuplicateNoteIds=true]
     * @returns {Promise<import('api').ApiReturn<'getAnkiNoteInfo'>>}
     */
    getAnkiNoteInfo(notes, fetchAdditionalInfo, fetchDuplicateNoteIds = true) {
        return this._invoke('getAnkiNoteInfo', {notes, fetchAdditionalInfo, fetchDuplicateNoteIds});
    }

    /**
     * @param {import('api').ApiParam<'injectAnkiNoteMedia', 'timestamp'>} timestamp
     * @param {import('api').ApiParam<'injectAnkiNoteMedia', 'definitionDetails'>} definitionDetails
     * @param {import('api').ApiParam<'injectAnkiNoteMedia', 'audioDetails'>} audioDetails
     * @param {import('api').ApiParam<'injectAnkiNoteMedia', 'screenshotDetails'>} screenshotDetails
     * @param {import('api').ApiParam<'injectAnkiNoteMedia', 'clipboardDetails'>} clipboardDetails
     * @param {import('api').ApiParam<'injectAnkiNoteMedia', 'dictionaryMediaDetails'>} dictionaryMediaDetails
     * @param {string} [ankiConnectionIdentity]
     * @param {import('anki').ConnectionConfiguration} [ankiConnectionConfiguration]
     * @returns {Promise<import('api').ApiReturn<'injectAnkiNoteMedia'>>}
     */
    injectAnkiNoteMedia(timestamp, definitionDetails, audioDetails, screenshotDetails, clipboardDetails, dictionaryMediaDetails, ankiConnectionIdentity, ankiConnectionConfiguration) {
        return this._invoke('injectAnkiNoteMedia', {timestamp, definitionDetails, audioDetails, screenshotDetails, clipboardDetails, dictionaryMediaDetails, ankiConnectionIdentity, ankiConnectionConfiguration});
    }

    /**
     * @param {import('api').ApiParam<'viewNotes', 'noteIds'>} noteIds
     * @param {import('api').ApiParam<'viewNotes', 'mode'>} mode
     * @param {import('api').ApiParam<'viewNotes', 'allowFallback'>} allowFallback
     * @returns {Promise<import('api').ApiReturn<'viewNotes'>>}
     */
    viewNotes(noteIds, mode, allowFallback) {
        return this._invoke('viewNotes', {noteIds, mode, allowFallback});
    }

    /**
     * @param {import('api').ApiParam<'suspendAnkiCardsForNote', 'noteId'>} noteId
     * @param {string} ankiConnectionIdentity
     * @returns {Promise<import('api').ApiReturn<'suspendAnkiCardsForNote'>>}
     */
    suspendAnkiCardsForNote(noteId, ankiConnectionIdentity) {
        return this._invoke('suspendAnkiCardsForNote', {noteId, ankiConnectionIdentity});
    }

    /**
     * @param {import('api').ApiParam<'getTermAudioInfoList', 'source'>} source
     * @param {import('api').ApiParam<'getTermAudioInfoList', 'term'>} term
     * @param {import('api').ApiParam<'getTermAudioInfoList', 'reading'>} reading
     * @param {import('api').ApiParam<'getTermAudioInfoList', 'languageSummary'>} languageSummary
     * @returns {Promise<import('api').ApiReturn<'getTermAudioInfoList'>>}
     */
    getTermAudioInfoList(source, term, reading, languageSummary) {
        return this._invoke('getTermAudioInfoList', {source, term, reading, languageSummary});
    }

    /**
     * @param {import('api').ApiParam<'commandExec', 'command'>} command
     * @param {import('api').ApiParam<'commandExec', 'params'>} [params]
     * @returns {Promise<import('api').ApiReturn<'commandExec'>>}
     */
    commandExec(command, params) {
        return this._invoke('commandExec', {command, params});
    }

    /**
     * @param {import('api').ApiParam<'sendMessageToFrame', 'frameId'>} frameId
     * @param {import('api').ApiParam<'sendMessageToFrame', 'message'>} message
     * @returns {Promise<import('api').ApiReturn<'sendMessageToFrame'>>}
     */
    sendMessageToFrame(frameId, message) {
        return this._invoke('sendMessageToFrame', {frameId, message});
    }

    /**
     * @param {import('api').ApiParam<'broadcastTab', 'message'>} message
     * @returns {Promise<import('api').ApiReturn<'broadcastTab'>>}
     */
    broadcastTab(message) {
        return this._invoke('broadcastTab', {message});
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'frameInformationGet'>>}
     */
    frameInformationGet() {
        return this._invoke('frameInformationGet', void 0);
    }

    /**
     * @param {import('api').ApiParam<'injectStylesheet', 'type'>} type
     * @param {import('api').ApiParam<'injectStylesheet', 'value'>} value
     * @returns {Promise<import('api').ApiReturn<'injectStylesheet'>>}
     */
    injectStylesheet(type, value) {
        return this._invoke('injectStylesheet', {type, value});
    }

    /**
     * @param {import('api').ApiParam<'getStylesheetContent', 'url'>} url
     * @returns {Promise<import('api').ApiReturn<'getStylesheetContent'>>}
     */
    getStylesheetContent(url) {
        return this._invoke('getStylesheetContent', {url});
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'getEnvironmentInfo'>>}
     */
    getEnvironmentInfo() {
        return this._invoke('getEnvironmentInfo', void 0);
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'clipboardGet'>>}
     */
    clipboardGet() {
        return this._invoke('clipboardGet', void 0);
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'getZoom'>>}
     */
    getZoom() {
        return this._invoke('getZoom', void 0);
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'getDefaultAnkiFieldTemplates'>>}
     */
    getDefaultAnkiFieldTemplates() {
        return this._invoke('getDefaultAnkiFieldTemplates', void 0);
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'getDictionaryInfo'>>}
     */
    getDictionaryInfo() {
        return this._invoke('getDictionaryInfo', void 0);
    }

    /**
     * @param {import('api').ApiParam<'deleteDictionaryByTitle', 'dictionaryTitle'>} dictionaryTitle
     * @param {string} [expectedGenerationId]
     * @returns {Promise<import('api').ApiReturn<'deleteDictionaryByTitle'>>}
     */
    deleteDictionaryByTitle(dictionaryTitle, expectedGenerationId) {
        return this._invoke('deleteDictionaryByTitle', {dictionaryTitle, expectedGenerationId});
    }

    /**
     * @param {import('api').ApiParams<'replaceDictionaryTitle'>} details
     * @returns {Promise<import('api').ApiReturn<'replaceDictionaryTitle'>>}
     */
    replaceDictionaryTitle(details) {
        return this._invoke('replaceDictionaryTitle', details);
    }

    /**
     * @param {import('api').ApiParam<'getDictionaryCounts', 'dictionaryNames'>} dictionaryNames
     * @param {import('api').ApiParam<'getDictionaryCounts', 'getTotal'>} getTotal
     * @returns {Promise<import('api').ApiReturn<'getDictionaryCounts'>>}
     */
    getDictionaryCounts(dictionaryNames, getTotal) {
        return this._invoke('getDictionaryCounts', {dictionaryNames, getTotal});
    }

    /**
     * @param {import('api').ApiParam<'getDictionaryTermProbe', 'dictionaryTitle'>} dictionaryTitle
     * @returns {Promise<import('api').ApiReturn<'getDictionaryTermProbe'>>}
     */
    getDictionaryTermProbe(dictionaryTitle) {
        return this._invoke('getDictionaryTermProbe', {dictionaryTitle});
    }

    /**
     * @param {import('api').ApiParams<'getDictionaryMaintenanceStatus'>} details
     * @returns {Promise<import('api').ApiReturn<'getDictionaryMaintenanceStatus'>>}
     */
    getDictionaryMaintenanceStatus(details) {
        return this._invoke('getDictionaryMaintenanceStatus', details);
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'debugDictionaryStorageState'>>}
     */
    debugDictionaryStorageState() {
        return this._invoke('debugDictionaryStorageState', void 0);
    }

    /**
     * @param {import('api').ApiParam<'verifyDictionaryVisibility', 'dictionaryTitle'>} dictionaryTitle
     * @param {import('api').ApiParam<'verifyDictionaryVisibility', 'requireEnabledForActiveProfile'>} requireEnabledForActiveProfile
     * @returns {Promise<import('api').ApiReturn<'verifyDictionaryVisibility'>>}
     */
    verifyDictionaryVisibility(dictionaryTitle, requireEnabledForActiveProfile) {
        return this._invoke('verifyDictionaryVisibility', {dictionaryTitle, requireEnabledForActiveProfile});
    }

    /**
     * @param {string} url
     * @returns {Promise<{contentBase64: string, fileName: string, contentType: string|null}>}
     */
    downloadDictionaryArchive(url) {
        return this._invoke('downloadDictionaryArchive', {url});
    }

    /**
     * @param {import('api').ApiParam<'setDictionaryImportMode', 'active'>} active
     * @param {string|undefined} [ownerId]
     * @param {boolean} [frontendPending]
     * @param {import('api').ApiParam<'setDictionaryImportMode', 'databaseUpdated'>} [databaseUpdated]
     * @returns {Promise<import('api').ApiReturn<'setDictionaryImportMode'>>}
     */
    async setDictionaryImportMode(active, ownerId, frontendPending = false, databaseUpdated = void 0) {
        if (active && typeof ownerId === 'string') {
            if (this._runtimeConnectionsShutdown) { throw new Error('Runtime connections have been shut down. Refresh the page to reconnect.'); }
            let session = this._dictionaryImportOwnerSessions.get(ownerId);
            if (session && !session.active) { throw new Error('Dictionary import session is retiring'); }
            if (!session) {
                session = {active: true};
                this._dictionaryImportOwnerSessions.set(ownerId, session);
            }
            try {
                await this._prepareDictionaryImportDispatch(ownerId);
            } catch (error) {
                if (session.active && this._dictionaryImportOwnerSessions.get(ownerId) === session) { this._dictionaryImportOwnerSessions.delete(ownerId); }
                throw error;
            }
            const prefixWildcardsSupported = this._dictionaryImportOwnerClient.getPrefixWildcardsSupported(ownerId);
            if (typeof prefixWildcardsSupported === 'boolean') {
                return {prefixWildcardsSupported};
            }
            return;
        }
        const session = typeof ownerId === 'string' ? this._dictionaryImportOwnerSessions.get(ownerId) : void 0;
        if (session) { session.active = false; }
        try {
            await this._invoke('setDictionaryImportMode', {
                active,
                ownerId,
                frontendPending,
                ...(typeof databaseUpdated !== 'undefined' ? {databaseUpdated} : {}),
            });
        } finally {
            if (!frontendPending && typeof ownerId === 'string' && this._dictionaryImportOwnerSessions.get(ownerId) === session) {
                this._dictionaryImportOwnerClient.close(ownerId);
                this._dictionaryImportOwnerSessions.delete(ownerId);
            }
        }
    }

    /**
     * Reconnect only before admitting a new mutation. The session token prevents
     * a pending reconnect or message transport from reviving a retired batch.
     * @param {string} ownerId
     * @returns {Promise<() => void>}
     */
    async _prepareDictionaryImportDispatch(ownerId) {
        const session = this._dictionaryImportOwnerSessions.get(ownerId);
        const assertActive = () => {
            if (this._runtimeConnectionsShutdown) { throw new Error('Runtime connections have been shut down. Refresh the page to reconnect.'); }
            if (!session?.active || this._dictionaryImportOwnerSessions.get(ownerId) !== session) {
                const error = new Error('Dictionary import session is inactive or retired');
                error.name = 'DictionaryImportSessionError';
                throw error;
            }
        };
        assertActive();
        await this._dictionaryImportOwnerClient.open(ownerId);
        assertActive();
        return assertActive;
    }

    /**
     * @param {string} operationId
     * @param {string|undefined} [workerGeneration]
     * @returns {Promise<import('offscreen').ImportOperationStatus>}
     */
    getDictionaryImportOperationStatus(operationId, workerGeneration) {
        return this._invoke('getDictionaryImportOperationStatus', {operationId, workerGeneration});
    }

    /**
     * @param {Promise<unknown>} response
     * @param {string} operationId
     * @returns {Promise<unknown>}
     */
    async _reconcileDictionaryImport(response, operationId) {
        try {
            return await response;
        } catch (error) {
            if (!(error instanceof Error) || !['DictionaryImportTransportError', 'OffscreenControlTransportError', 'DictionaryWorkerTransportError'].includes(error.name)) { throw error; }
            let status;
            try { status = await this.getDictionaryImportOperationStatus(operationId); } catch (_) { /* Outcome remains unknown. */ }
            if (status?.operationId === operationId) {
                if (status.state === 'completed') {
                    const result = /** @type {{errors?: unknown[]}|null} */ (status.result);
                    if (Array.isArray(result?.errors)) {
                        result.errors = result.errors.map((item) => ExtensionError.deserialize(/** @type {import('core').SerializedError} */ (item)));
                    }
                    return result;
                }
                if (status.error && ['failed', 'cancelled'].includes(status.state)) { throw ExtensionError.deserialize(status.error); }
            }
            const outcomeError = new Error(`Dictionary import outcome unknown (${operationId}); import was not retried: ${error.message}`);
            outcomeError.cause = error;
            throw outcomeError;
        }
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'purgeDatabase'>>}
     */
    purgeDatabase() {
        return this._invoke('purgeDatabase', void 0);
    }

    /**
     * @param {import('api').ApiParam<'getMedia', 'targets'>} targets
     * @returns {Promise<import('api').ApiReturn<'getMedia'>>}
     */
    getMedia(targets) {
        return this._invoke('getMedia', {targets});
    }

    /**
     * @param {import('api').PmApiParam<'drawMedia', 'requests'>} requests
     * @param {Transferable[]} transferables
     */
    drawMedia(requests, transferables) {
        const worker = this._mediaDrawingWorker;
        const generation = this._mediaDrawingWorkerGeneration;
        if (worker === null) { return; }
        void this._ensureMediaDrawingWorkerConnected().then(() => {
            if (worker !== this._mediaDrawingWorker || generation !== this._mediaDrawingWorkerGeneration) { return; }
            worker.postMessage({action: 'drawMedia', params: {requests}}, transferables);
        }).catch(() => {
            // Ignore media draw failures here; the runtime error paths above now surface backend/bridge failures explicitly.
        });
    }

    /**
     * @param {import('api').ApiParam<'logGenericErrorBackend', 'error'>} error
     * @param {import('api').ApiParam<'logGenericErrorBackend', 'level'>} level
     * @param {import('api').ApiParam<'logGenericErrorBackend', 'context'>} context
     * @returns {Promise<import('api').ApiReturn<'logGenericErrorBackend'>>}
     */
    logGenericErrorBackend(error, level, context) {
        return this._invoke('logGenericErrorBackend', {error, level, context});
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'logIndicatorClear'>>}
     */
    logIndicatorClear() {
        return this._invoke('logIndicatorClear', void 0);
    }

    /**
     * @param {import('api').ApiParam<'modifySettings', 'targets'>} targets
     * @param {import('api').ApiParam<'modifySettings', 'source'>} source
     * @returns {Promise<import('api').ApiReturn<'modifySettings'>>}
     */
    modifySettings(targets, source) {
        return this._invoke('modifySettings', {targets, source});
    }

    /**
     * @param {import('api').ApiParam<'getSettings', 'targets'>} targets
     * @returns {Promise<import('api').ApiReturn<'getSettings'>>}
     */
    getSettings(targets) {
        return this._invoke('getSettings', {targets});
    }

    /**
     * @param {import('api').ApiParam<'setAllSettings', 'value'>} value
     * @param {import('api').ApiParam<'setAllSettings', 'source'>} source
     * @returns {Promise<import('api').ApiReturn<'setAllSettings'>>}
     */
    setAllSettings(value, source) {
        return this._invoke('setAllSettings', {value, source});
    }

    /**
     * @param {import('api').ApiParams<'getOrCreateSearchPopup'>} details
     * @returns {Promise<import('api').ApiReturn<'getOrCreateSearchPopup'>>}
     */
    getOrCreateSearchPopup(details) {
        return this._invoke('getOrCreateSearchPopup', details);
    }

    /**
     * @param {import('api').ApiParam<'isTabSearchPopup', 'tabId'>} tabId
     * @returns {Promise<import('api').ApiReturn<'isTabSearchPopup'>>}
     */
    isTabSearchPopup(tabId) {
        return this._invoke('isTabSearchPopup', {tabId});
    }

    /**
     * @param {import('api').ApiParam<'triggerDatabaseUpdated', 'type'>} type
     * @param {import('api').ApiParam<'triggerDatabaseUpdated', 'cause'>} cause
     * @returns {Promise<import('api').ApiReturn<'triggerDatabaseUpdated'>>}
     */
    triggerDatabaseUpdated(type, cause) {
        return this._invoke('triggerDatabaseUpdated', {type, cause});
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'testMecab'>>}
     */
    testMecab() {
        return this._invoke('testMecab', void 0);
    }

    /**
     * @param {string} url
     * @returns {Promise<import('api').ApiReturn<'testYomitanApi'>>}
     */
    testYomitanApi(url) {
        return this._invoke('testYomitanApi', {url});
    }

    /**
     * @param {import('api').ApiParam<'isTextLookupWorthy', 'text'>} text
     * @param {import('api').ApiParam<'isTextLookupWorthy', 'language'>} language
     * @returns {Promise<import('api').ApiReturn<'isTextLookupWorthy'>>}
     */
    isTextLookupWorthy(text, language) {
        return this._invoke('isTextLookupWorthy', {text, language});
    }

    /**
     * @param {import('api').ApiParam<'getTermFrequencies', 'termReadingList'>} termReadingList
     * @param {import('api').ApiParam<'getTermFrequencies', 'dictionaries'>} dictionaries
     * @returns {Promise<import('api').ApiReturn<'getTermFrequencies'>>}
     */
    getTermFrequencies(termReadingList, dictionaries) {
        return this._invoke('getTermFrequencies', {termReadingList, dictionaries});
    }

    /**
     * @param {import('api').ApiParam<'findAnkiNotes', 'query'>} query
     * @returns {Promise<import('api').ApiReturn<'findAnkiNotes'>>}
     */
    findAnkiNotes(query) {
        return this._invoke('findAnkiNotes', {query});
    }

    /**
     * @param {import('api').ApiParam<'openCrossFramePort', 'targetTabId'>} targetTabId
     * @param {import('api').ApiParam<'openCrossFramePort', 'targetFrameId'>} targetFrameId
     * @returns {Promise<import('api').ApiReturn<'openCrossFramePort'>>}
     */
    openCrossFramePort(targetTabId, targetFrameId) {
        return this._invoke('openCrossFramePort', {targetTabId, targetFrameId});
    }

    /**
     * This is used to keep the background page alive on Firefox MV3, as it does not support offscreen.
     * The reason that backend persistency is required on FF is actually different from the reason it's required on Chromium --
     * on Chromium, persistency (which we achieve via the offscreen page, not via this heartbeat) is required because the load time
     * for the IndexedDB is incredibly long, which makes the first lookup after the extension sleeps take one minute+, which is
     * not acceptable. However, on Firefox, the database is backed by sqlite and starts very fast. Instead, the problem is that the
     * media-drawing-worker on the frontend holds a MessagePort to the database-worker on the backend, which closes when the extension
     * sleeps, because the database-worker is killed and currently there is no way to detect a closed port due to
     * https://github.com/whatwg/html/issues/1766 / https://github.com/whatwg/html/issues/10201
     * So this is our only choice. We can remove this once there is a way to gracefully detect the closed MessagePort and rebuild it.
     * @returns {Promise<import('api').ApiReturn<'heartbeat'>>}
     */
    heartbeat() {
        return this._invoke('heartbeat', void 0);
    }

    /**
     * @param {Blob} archiveContent
     * @param {import('dictionary-importer').ImportDetails} details
     * @param {?import('dictionary-worker').ImportProgressCallback} onProgress
     * @param {string} [operationId]
     * @param {string|undefined} [ownerId]
     * @returns {Promise<unknown>}
     */
    async importDictionaryOffscreen(archiveContent, details, onProgress, operationId = `${Date.now()}:${crypto.randomUUID()}`, ownerId) {
        const pmTransportError = this._getPmTransportError();
        if (pmTransportError !== null && (this._runtimeConnectionsShutdown || !this._canReconnectBackendPort())) {
            throw pmTransportError;
        }
        const assertOwnerActive = typeof ownerId === 'string' ? await this._prepareDictionaryImportDispatch(ownerId) : void 0;
        const channel = new MessageChannel();
        return this._reconcileDictionaryImport(new Promise((resolve, reject) => {
            const shutdownReject = configureDictionaryRuntimeImportResponse(this._shutdownRejectors, channel.port1, resolve, reject, onProgress, 'Dictionary runtime import');
            try {
                void this._pmInvoke('importDictionaryOffscreen', {archiveContent, details, operationId, ownerId}, [channel.port2], assertOwnerActive).catch((error) => {
                    shutdownReject(error instanceof Error ? error : new Error(String(error)));
                });
            } catch (error) {
                shutdownReject(error instanceof Error ? error : new Error(String(error)));
            }
        }), operationId);
    }

    /**
     * @param {string} url
     * @param {import('dictionary-importer').ImportDetails} details
     * @param {?import('dictionary-worker').ImportProgressCallback} onProgress
     * @param {string} [operationId]
     * @param {string|undefined} [ownerId]
     * @returns {Promise<unknown>}
     */
    async importDictionaryUrlOffscreen(url, details, onProgress, operationId = `${Date.now()}:${crypto.randomUUID()}`, ownerId) {
        const pmTransportError = this._getPmTransportError();
        if (pmTransportError !== null && (this._runtimeConnectionsShutdown || !this._canReconnectBackendPort())) {
            throw pmTransportError;
        }
        const assertOwnerActive = typeof ownerId === 'string' ? await this._prepareDictionaryImportDispatch(ownerId) : void 0;
        const channel = new MessageChannel();
        return this._reconcileDictionaryImport(new Promise((resolve, reject) => {
            const shutdownReject = configureDictionaryRuntimeImportResponse(this._shutdownRejectors, channel.port1, resolve, reject, onProgress, 'Dictionary runtime URL import');
            try {
                void this._pmInvoke('importDictionaryUrlOffscreen', {url, details, operationId, ownerId}, [channel.port2], assertOwnerActive).catch((error) => {
                    shutdownReject(error instanceof Error ? error : new Error(String(error)));
                });
            } catch (error) {
                shutdownReject(error instanceof Error ? error : new Error(String(error)));
            }
        }), operationId);
    }

    /**
     * @param {Transferable[]} transferables
     */
    async registerOffscreenPort(transferables) {
        await this._pmInvoke('registerOffscreenPort', void 0, transferables);
    }

    /**
     * @param {MessagePort} port
     * @param {{expectedMediaDrawingWorkerGeneration?: number}} [options]
     */
    async connectToDatabaseWorker(port, options = {}) {
        await this._pmInvoke('connectToDatabaseWorker', void 0, [port]);
        if (this._runtimeConnectionsShutdown) {
            try {
                port.close();
            } catch (_) {
                // Ignore close failures for late media worker bridge success after shutdown.
            }
            throw new Error('Runtime connections have been shut down. Refresh the page to reconnect.');
        }
        const expectedMediaDrawingWorkerGeneration = options.expectedMediaDrawingWorkerGeneration;
        if (typeof expectedMediaDrawingWorkerGeneration === 'number' && expectedMediaDrawingWorkerGeneration !== this._mediaDrawingWorkerGeneration) {
            try {
                port.close();
            } catch (_) {
                // Ignore close failures for stale media worker bridge setup.
            }
            throw new Error('Media drawing worker changed while connecting. Restarting media bridge.');
        }
        this._mediaDrawingWorkerConnected = true;
    }

    /**
     * @returns {Promise<void>}
     */
    async ensureMediaDrawingWorkerConnected() {
        await this._ensureMediaDrawingWorkerConnected();
    }

    /**
     * @returns {Promise<import('api').ApiReturn<'getLanguageSummaries'>>}
     */
    getLanguageSummaries() {
        return this._invoke('getLanguageSummaries', void 0);
    }

    /**
     * @param {string} ankiConnectionIdentity
     * @returns {Promise<import('api').ApiReturn<'forceSync'>>}
     */
    forceSync(ankiConnectionIdentity) {
        return this._invoke('forceSync', {ankiConnectionIdentity});
    }

    /**
     * @param {string} url
     * @returns {Promise<{data: string, contentType: string}|null>}
     */
    fetchLocalAudioData(url) {
        return this._invoke('fetchLocalAudioData', {url});
    }

    // Utilities

    /**
     * @template {import('api').ApiNames} TAction
     * @template {import('api').ApiParams<TAction>} TParams
     * @param {TAction} action
     * @param {TParams} params
     * @returns {Promise<import('api').ApiReturn<TAction>>}
     */
    _invoke(action, params) {
        if (this._runtimeConnectionsShutdown) {
            return Promise.reject(new Error('Runtime connections have been shut down. Refresh the page to reconnect.'));
        }
        /** @type {import('api').ApiMessage<TAction>} */
        const data = {action, params};
        return new Promise((resolve, reject) => {
            let settled = false;
            let retriedTransientFailure = false;
            /**
             * @returns {boolean}
             */
            const finalizeRequest = () => {
                if (settled) { return false; }
                settled = true;
                this._shutdownRejectors.delete(shutdownReject);
                globalThis.clearTimeout(timeoutId);
                return true;
            };
            /**
             * @param {unknown} error
             */
            const shutdownReject = (error) => {
                if (finalizeRequest()) { reject(error); }
            };
            const timeoutMs = this._getInvokeTimeoutMs(action);
            const timeoutId = globalThis.setTimeout(() => {
                shutdownReject(new Error(`Timed out waiting for backend response to ${String(action)} after ${String(timeoutMs)}ms. You may need to refresh the page.`));
            }, timeoutMs);
            this._shutdownRejectors.add(shutdownReject);
            const attemptSend = () => {
                if (this._runtimeConnectionsShutdown) {
                    shutdownReject(new Error('Runtime connections have been shut down. Refresh the page to reconnect.'));
                    return;
                }
                try {
                    this._webExtension.sendMessage(data, (response) => {
                        if (settled) { return; }
                        // Browser callbacks run after sendMessage returns. Their
                        // failures must settle here, not escape the outer catch.
                        try {
                            const runtimeError = this._webExtension.getLastError();
                            if (settled) { return; }
                            if (runtimeError !== null) {
                                if (!retriedTransientFailure && this._shouldRetryInvokeAfterRuntimeError(action, runtimeError)) {
                                    retriedTransientFailure = true;
                                    setTimeout(() => {
                                        if (settled) { return; }
                                        if (this._runtimeConnectionsShutdown) {
                                            shutdownReject(new Error('Runtime connections have been shut down. Refresh the page to reconnect.'));
                                            return;
                                        }
                                        attemptSend();
                                    }, 100);
                                    return;
                                }
                                shutdownReject(runtimeError);
                                return;
                            }
                            if (response !== null && typeof response === 'object') {
                                const {error} = /** @type {import('core').UnknownObject} */ (response);
                                if (typeof error !== 'undefined') {
                                    shutdownReject(ExtensionError.deserialize(/** @type {import('core').SerializedError} */(error)));
                                } else {
                                    const {result} = /** @type {import('core').UnknownObject} */ (response);
                                    if (finalizeRequest()) { resolve(/** @type {import('api').ApiReturn<TAction>} */(result)); }
                                }
                            } else {
                                const message = response === null ? 'Unexpected null response. You may need to refresh the page.' : `Unexpected response of type ${typeof response}. You may need to refresh the page.`;
                                shutdownReject(new Error(`${message} (${JSON.stringify(data)})`));
                            }
                        } catch (error) {
                            shutdownReject(error);
                        }
                    });
                } catch (e) {
                    shutdownReject(e);
                }
            };
            attemptSend();
        });
    }

    /**
     * @template {import('api').ApiNames} TAction
     * @param {TAction} action
     * @returns {number}
     */
    _getInvokeTimeoutMs(action) {
        switch (action) {
            case 'downloadDictionaryArchive':
            case 'purgeDatabase':
            case 'triggerDatabaseUpdated':
            case 'modifySettings':
            case 'setAllSettings':
                return apiInvokeExtendedTimeoutMs;
            default:
                return apiInvokeTimeoutMs;
        }
    }

    /**
     * @template {import('api').ApiNames} TAction
     * @param {TAction} action
     * @param {Error} error
     * @returns {boolean}
     */
    _shouldRetryInvokeAfterRuntimeError(action, error) {
        const message = error.message;
        const transientDisconnect = (
            message.includes('Receiving end does not exist') ||
            message.includes('Could not establish connection') ||
            message.includes('The message port closed before a response was received')
        );
        if (!transientDisconnect) {
            return false;
        }
        switch (action) {
            case 'optionsGet':
            case 'optionsGetProfile':
            case 'optionsGetFull':
            case 'optionsGetDictionaryVisibility':
            case 'termsFind':
            case 'parseText':
            case 'kanjiFind':
            case 'getEnvironmentInfo':
            case 'frameInformationGet':
            case 'getDictionaryInfo':
            case 'getDictionaryCounts':
            case 'verifyDictionaryVisibility':
            case 'debugDictionaryLookupState':
            case 'debugDictionaryStorageState':
            case 'getMedia':
            case 'getSettings':
            case 'getLanguageSummaries':
            case 'heartbeat':
                return true;
            default:
                return false;
        }
    }

    /**
     * @template {import('api').PmApiNames} TAction
     * @template {import('api').PmApiParams<TAction>} TParams
     * @param {TAction} action
     * @param {TParams} params
     * @param {Transferable[]} transferables
     * @param {() => void} [assertBeforeDispatch]
     */
    async _pmInvoke(action, params, transferables, assertBeforeDispatch) {
        // on firefox, there is no service worker, so we instead use a MessageChannel which is established
        // via a handshake via a SharedWorker
        if (!('serviceWorker' in navigator)) {
            if (this._runtimeConnectionsShutdown) {
                throw new Error('Runtime connections have been shut down. Refresh the page to reconnect.');
            }
            if (this._backendPort === null) {
                await this._reconnectBackendPort();
            }
            const backendPort = this._backendPort;
            const transportError = this._getPmTransportError();
            if (transportError !== null) {
                throw transportError;
            }
            if (backendPort === null) {
                throw new Error('Backend message port is not available. You may need to refresh the page.');
            }
            assertBeforeDispatch?.();
            try {
                backendPort.postMessage({action, params}, transferables);
            } catch (error) {
                this._setBackendPort(null);
                await this._reconnectBackendPort();
                if (this._backendPort === null) {
                    throw new Error('Backend message port is not available. You may need to refresh the page.');
                }
                assertBeforeDispatch?.();
                try {
                    this._backendPort.postMessage({action, params}, transferables);
                } catch (retryError) {
                    this._setBackendPort(null);
                    throw new Error(`Failed to send backend message over the shared-worker bridge. You may need to refresh the page. ${retryError instanceof Error ? retryError.message : String(retryError)}`);
                }
            }
        } else {
            let retryableFailure = null;
            for (let attempt = 0; attempt < 2; attempt++) {
                if (this._runtimeConnectionsShutdown) {
                    throw new Error('Runtime connections have been shut down. Refresh the page to reconnect.');
                }
                let timeoutId = null;
                /** @type {(error: Error) => void} */
                let shutdownReject = () => {};
                try {
                    const serviceWorkerRegistrationValue = await /** @type {Promise<unknown>} */ (Promise.race([
                        navigator.serviceWorker.ready,
                        new Promise((_, reject) => {
                            timeoutId = globalThis.setTimeout(() => {
                                reject(new Error(`Timed out waiting for active service worker after ${String(pmTransportTimeoutMs)}ms`));
                            }, pmTransportTimeoutMs);
                        }),
                        new Promise((_, reject) => {
                            shutdownReject = (error) => {
                                reject(error);
                            };
                            this._shutdownRejectors.add(shutdownReject);
                        }),
                    ]));
                    if (
                        typeof serviceWorkerRegistrationValue !== 'object' ||
                        serviceWorkerRegistrationValue === null ||
                        !('active' in serviceWorkerRegistrationValue)
                    ) {
                        throw new Error(`[${self.constructor.name}] invalid service worker registration`);
                    }
                    const serviceWorkerRegistration = /** @type {ServiceWorkerRegistration} */ (serviceWorkerRegistrationValue);
                    if (serviceWorkerRegistration.active === null) {
                        throw new Error(`[${self.constructor.name}] no active service worker`);
                    }
                    assertBeforeDispatch?.();
                    try {
                        serviceWorkerRegistration.active.postMessage({action, params}, transferables);
                        return;
                    } catch (error) {
                        throw new Error(`Failed to send backend message to the service worker. You may need to refresh the page. ${error instanceof Error ? error.message : String(error)}`);
                    }
                } catch (error) {
                    const normalizedError = error instanceof Error ? error : new Error(String(error));
                    retryableFailure = normalizedError;
                    if (attempt >= 1 || !this._shouldRetryPmServiceWorkerFailure(normalizedError)) {
                        throw normalizedError;
                    }
                    if (this._runtimeConnectionsShutdown) {
                        throw new Error('Runtime connections have been shut down. Refresh the page to reconnect.');
                    }
                    await sleep(100);
                } finally {
                    this._shutdownRejectors.delete(shutdownReject);
                    if (timeoutId !== null) {
                        globalThis.clearTimeout(timeoutId);
                    }
                }
            }
            throw retryableFailure ?? new Error('Failed to send backend message to the service worker. You may need to refresh the page.');
        }
    }

    /**
     * @returns {Error|null}
     */
    _getPmTransportError() {
        if (this._runtimeConnectionsShutdown) {
            return new Error('Runtime connections have been shut down. Refresh the page to reconnect.');
        }
        if (!('serviceWorker' in navigator)) {
            return this._backendPort === null ? new Error('Backend message port is not available. You may need to refresh the page.') : null;
        }
        return null;
    }

    /**
     * @param {MessagePort|null} backendPort
     * @returns {void}
     */
    _setBackendPort(backendPort) {
        if (backendPort === null) {
            this._mediaDrawingWorkerConnected = false;
        }
        if (this._backendPort !== null && this._backendPort !== backendPort) {
            try {
                this._backendPort.close();
            } catch (_) {
                // Ignore close failures for stale backend ports.
            }
        }
        this._backendPort = backendPort;
        if (this._backendPort !== null) {
            this._backendPort.onmessageerror = () => {
                if (this._backendPort !== backendPort) { return; }
                this._setBackendPort(null);
            };
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _reconnectBackendPort() {
        if (this._runtimeConnectionsShutdown) {
            return;
        }
        if (!this._canReconnectBackendPort()) {
            return;
        }
        if (this._backendReconnectPromise !== null) {
            await this._backendReconnectPromise;
            return;
        }
        this._backendReconnectPromise = (async () => {
            const backendPort = this._createFirefoxBackendPort();
            if (this._runtimeConnectionsShutdown) {
                try {
                    backendPort.close();
                } catch (_) {
                    // Ignore close failures for late backend bridge success after shutdown.
                }
                throw new Error('Runtime connections have been shut down. Refresh the page to reconnect.');
            }
            this._setBackendPort(backendPort);
        })();
        try {
            await this._backendReconnectPromise;
        } finally {
            this._backendReconnectPromise = null;
        }
    }

    /**
     * @returns {boolean}
     */
    _canReconnectBackendPort() {
        return (
            !('serviceWorker' in navigator) &&
            typeof SharedWorker === 'function' &&
            typeof MessageChannel === 'function' &&
            window.location.protocol === new URL(import.meta.url).protocol
        );
    }

    /**
     * @returns {MessagePort}
     * @throws {Error} If the Firefox backend channel cannot be initialized.
     */
    _createFirefoxBackendPort() {
        return createFirefoxBackendPort();
    }

    /**
     * @param {Error} error
     * @returns {boolean}
     */
    _shouldRetryPmServiceWorkerFailure(error) {
        const {message} = error;
        return (
            message.includes('no active service worker') ||
            message.includes('Failed to send backend message to the service worker')
        );
    }

    /**
     * @returns {Promise<void>}
     */
    async _ensureMediaDrawingWorkerConnected() {
        if (this._mediaDrawingWorker === null || this._mediaDrawingWorkerConnected) {
            return;
        }
        if (this._mediaDrawingWorkerConnectPromise !== null) {
            if (this._mediaDrawingWorkerConnectGeneration !== this._mediaDrawingWorkerGeneration) {
                this._mediaDrawingWorkerConnectPromise = null;
            } else {
                await this._mediaDrawingWorkerConnectPromise;
                return;
            }
        }
        this._mediaDrawingWorkerConnectGeneration = this._mediaDrawingWorkerGeneration;
        const connectPromise = (async () => {
            const mediaDrawingWorker = this._mediaDrawingWorker;
            const mediaDrawingWorkerGeneration = this._mediaDrawingWorkerGeneration;
            const mediaDrawingWorkerToBackendChannel = new MessageChannel();
            try {
                mediaDrawingWorker?.postMessage({action: 'connectToDatabaseWorker'}, [mediaDrawingWorkerToBackendChannel.port2]);
                await this.connectToDatabaseWorker(mediaDrawingWorkerToBackendChannel.port1, {expectedMediaDrawingWorkerGeneration: mediaDrawingWorkerGeneration});
            } catch (error) {
                for (const port of [mediaDrawingWorkerToBackendChannel.port1, mediaDrawingWorkerToBackendChannel.port2]) {
                    try {
                        port.close();
                    } catch (_) {
                        // Ignore close failures for failed media bridge setup.
                    }
                }
                throw error;
            }
        })();
        this._mediaDrawingWorkerConnectPromise = connectPromise;
        try {
            await connectPromise;
        } finally {
            if (this._mediaDrawingWorkerConnectPromise === connectPromise) {
                this._mediaDrawingWorkerConnectPromise = null;
            }
        }
    }
}
