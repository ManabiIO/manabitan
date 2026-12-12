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

import {ExtensionError} from '../core/extension-error.js';
import {parseJson} from '../core/json.js';
import {isObjectNotArray} from '../core/object-utilities.js';
import {generateId} from '../core/utilities.js';
import {createAnkiNoteNativeDuplicateSearchDetails, getAnkiNotePrimaryField, normalizeAnkiDuplicateScope} from '../data/anki-note-query-util.js';

/** @returns {ExtensionError} */
function createConnectionChangedError() {
    const error = new ExtensionError('Anki connection settings changed during request');
    error.data = {code: 'ankiConnectionChanged'};
    return error;
}

/**
 * Bind a sequence of Anki calls to one client and configuration, including
 * when the owner replaces the client between calls.
 * @param {() => AnkiConnect} getClient
 * @returns {() => void}
 */
export function createAnkiConnectionGuard(getClient) {
    const client = getClient();
    const {connectionIdentity} = client;
    return () => {
        if (getClient() !== client || client.connectionIdentity !== connectionIdentity) {
            throw createConnectionChangedError();
        }
    };
}

/**
 * This class controls communication with Anki via the AnkiConnect plugin.
 */
export class AnkiConnect {
    /**
     * Creates a new instance.
     */
    constructor() {
        /** @type {boolean} */
        this._enabled = false;
        /** @type {?string} */
        this._server = null;
        /** @type {number} */
        this._localVersion = 2;
        /** @type {number} */
        this._remoteVersion = 0;
        /** @type {?Promise<number>} */
        this._versionCheckPromise = null;
        /** @type {number} */
        this._connectionGeneration = 0;
        /** @type {string} */
        this._connectionIdentity = generateId(16);
        /** @type {?string} */
        this._apiKey = null;
    }

    /** @type {string} An opaque identity for this client and its current configuration. */
    get connectionIdentity() {
        return this._connectionIdentity;
    }

    /**
     * @param {unknown} identity
     * @throws {ExtensionError} The caller's destination is no longer current.
     */
    assertConnectionIdentity(identity) {
        if (identity !== this._connectionIdentity) { throw createConnectionChangedError(); }
    }

    /**
     * @returns {import('anki').ConnectionSnapshot}
     * @throws {Error} The client has not been configured yet.
     */
    captureConnection() {
        if (this._server === null) { throw new Error('Anki connection is not configured'); }
        return {
            identity: this._connectionIdentity,
            configuration: {server: this._server, enabled: this._enabled, apiKey: this._apiKey},
        };
    }

    /**
     * Gets the URL of the AnkiConnect server.
     * @type {?string}
     */
    get server() {
        return this._server;
    }

    /**
     * Assigns the URL of the AnkiConnect server.
     * @param {string} value The new server URL to assign.
     */
    set server(value) {
        if (this._server === value) { return; }
        this._server = value;
        this._invalidateVersionCheck();
    }

    /**
     * Gets whether or not server communication is enabled.
     * @type {boolean}
     */
    get enabled() {
        return this._enabled;
    }

    /**
     * Sets whether or not server communication is enabled.
     * @param {boolean} value The enabled state.
     */
    set enabled(value) {
        if (this._enabled === value) { return; }
        this._enabled = value;
        this._invalidateVersionCheck();
    }

    /**
     * Gets the API key used when connecting to AnkiConnect.
     * The value will be `null` if no API key is used.
     * @type {?string}
     */
    get apiKey() {
        return this._apiKey;
    }

    /**
     * Sets the API key used when connecting to AnkiConnect.
     * @param {?string} value The API key to use, or `null` if no API key should be used.
     */
    set apiKey(value) {
        if (this._apiKey === value) { return; }
        this._apiKey = value;
        this._invalidateVersionCheck();
    }

    /**
     * Checks whether a connection to AnkiConnect can be established.
     * @returns {Promise<boolean>} `true` if the connection was made, `false` otherwise.
     */
    async isConnected() {
        const generation = this._connectionGeneration;
        try {
            await this._getVersion(generation);
            this._assertConnectionGeneration(generation);
            return true;
        } catch (e) {
            return false;
        }
    }

    /**
     * Gets the AnkiConnect API version number.
     * @returns {Promise<?number>} The version number
     */
    async getVersion() {
        if (!this._enabled) { return null; }
        const generation = await this._checkVersion();
        const result = await this._getVersion(generation);
        this._assertConnectionGeneration(generation);
        return result;
    }

    /**
     * @param {import('anki').Note} note
     * @returns {Promise<?import('anki').NoteId>}
     */
    async addNote(note) {
        if (!this._enabled) { return null; }
        const generation = await this._checkVersion();
        const result = await this._invoke('addNote', {note}, generation);
        this._assertConnectionGeneration(generation);
        if (result !== null && typeof result !== 'number') {
            throw this._createUnexpectedResultError('number|null', result);
        }
        return result;
    }

    /**
     * @param {import('anki').Note[]} notes
     * @returns {Promise<?((number | null)[] | null)>}
     */
    async addNotes(notes) {
        if (!this._enabled) { return null; }
        const generation = await this._checkVersion();
        const result = await this._invoke('addNotes', {notes}, generation);
        this._assertConnectionGeneration(generation);
        if (result !== null && !Array.isArray(result)) {
            throw this._createUnexpectedResultError('(number | null)[] | null', result);
        }
        return result;
    }

    /**
     * @param {import('anki').Note} noteWithId
     * @returns {Promise<null>}
     */
    async updateNoteFields(noteWithId) {
        if (!this._enabled) { return null; }
        const generation = await this._checkVersion();
        const result = await this._invoke('updateNoteFields', {note: noteWithId}, generation);
        this._assertConnectionGeneration(generation);
        if (result !== null) {
            throw this._createUnexpectedResultError('null', result);
        }
        return result;
    }


    /**
     * @param {import('anki').Note[]} notes
     * @returns {Promise<boolean[]>}
     */
    async canAddNotes(notes) {
        if (!this._enabled) { return new Array(notes.length).fill(false); }
        const generation = await this._checkVersion();
        const result = await this._invoke('canAddNotes', {notes}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeArray(result, notes.length, 'boolean');
    }

    /**
     * @param {import('anki').Note[]} notes
     * @returns {Promise<import('anki').CanAddNotesDetail[]>}
     */
    async canAddNotesWithErrorDetail(notes) {
        if (!this._enabled) { return notes.map(() => ({canAdd: false, error: null})); }
        const generation = await this._checkVersion();
        const result = await this._invoke('canAddNotesWithErrorDetail', {notes}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeCanAddNotesWithErrorDetailArray(result, notes.length);
    }

    /**
     * @param {import('anki').NoteId[]} noteIds
     * @returns {Promise<(?import('anki').NoteInfo)[]>}
     */
    async notesInfo(noteIds) {
        if (!this._enabled) { return []; }
        const generation = await this._checkVersion();
        const result = await this._invoke('notesInfo', {notes: noteIds}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeNoteInfoArray(result);
    }

    /**
     * @param {import('anki').CardId[]} cardIds
     * @returns {Promise<(?import('anki').CardInfo)[]>}
     */
    async cardsInfo(cardIds) {
        if (!this._enabled) { return []; }
        const generation = await this._checkVersion();
        const result = await this._invoke('cardsInfo', {cards: cardIds}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeCardInfoArray(result);
    }

    /**
     * @returns {Promise<string[]>}
     */
    async getDeckNames() {
        if (!this._enabled) { return []; }
        const generation = await this._checkVersion();
        const result = await this._invoke('deckNames', {}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeArray(result, -1, 'string');
    }

    /**
     * @returns {Promise<string[]>}
     */
    async getModelNames() {
        if (!this._enabled) { return []; }
        const generation = await this._checkVersion();
        const result = await this._invoke('modelNames', {}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeArray(result, -1, 'string');
    }

    /**
     * @param {string} modelName
     * @returns {Promise<string[]>}
     */
    async getModelFieldNames(modelName) {
        if (!this._enabled) { return []; }
        const generation = await this._checkVersion();
        const result = await this._invoke('modelFieldNames', {modelName}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeArray(result, -1, 'string');
    }

    /**
     * @param {string} query
     * @returns {Promise<import('anki').CardId[]>}
     */
    async guiBrowse(query) {
        if (!this._enabled) { return []; }
        const generation = await this._checkVersion();
        const result = await this._invoke('guiBrowse', {query}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeArray(result, -1, 'number');
    }

    /**
     * @param {import('anki').NoteId} noteId
     * @returns {Promise<import('anki').CardId[]>}
     */
    async guiBrowseNote(noteId) {
        const generation = this._connectionGeneration;
        const result = await this.guiBrowse(`nid:${noteId}`);
        this._assertConnectionGeneration(generation);
        return result;
    }

    /**
     * @param {import('anki').NoteId[]} noteIds
     * @returns {Promise<import('anki').CardId[]>}
     */
    async guiBrowseNotes(noteIds) {
        const generation = this._connectionGeneration;
        const result = await this.guiBrowse(`nid:${noteIds.join(',')}`);
        this._assertConnectionGeneration(generation);
        return result;
    }

    /**
     * Opens the note editor GUI.
     * @param {import('anki').NoteId} noteId The ID of the note.
     * @returns {Promise<void>} Nothing is returned.
     */
    async guiEditNote(noteId) {
        const generation = this._connectionGeneration;
        await this._invoke('guiEditNote', {note: noteId}, generation);
        this._assertConnectionGeneration(generation);
    }

    /**
     * Stores a file with the specified base64-encoded content inside Anki's media folder.
     * @param {string} fileName The name of the file.
     * @param {string} content The base64-encoded content of the file.
     * @returns {Promise<?string>} The actual file name used to store the file, which may be different; or `null` if the file was not stored.
     * @throws {Error} An error is thrown is this object is not enabled.
     */
    async storeMediaFile(fileName, content) {
        if (!this._enabled) {
            throw new Error('AnkiConnect not enabled');
        }
        const generation = await this._checkVersion();
        const result = await this._invoke('storeMediaFile', {filename: fileName, data: content}, generation);
        this._assertConnectionGeneration(generation);
        if (result !== null && typeof result !== 'string') {
            throw this._createUnexpectedResultError('string|null', result);
        }
        return result;
    }

    /**
     * Finds notes matching a query.
     * @param {string} query Searches for notes matching a query.
     * @returns {Promise<import('anki').NoteId[]>} An array of note IDs.
     * @see https://docs.ankiweb.net/searching.html
     */
    async findNotes(query) {
        if (!this._enabled) { return []; }
        const generation = await this._checkVersion();
        const result = await this._invoke('findNotes', {query}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeArray(result, -1, 'number');
    }

    /**
     * @param {import('anki').Note[]} notes
     * @returns {Promise<import('anki').NoteId[][]>}
     */
    async findNoteIds(notes) {
        if (!this._enabled) { return []; }
        if (notes.length === 0) { return []; }
        const generation = await this._checkVersion();

        const modelNamesAndIdsResult = await this._invoke('modelNamesAndIds', {}, generation);
        this._assertConnectionGeneration(generation);
        if (typeof modelNamesAndIdsResult !== 'object' || modelNamesAndIdsResult === null || Array.isArray(modelNamesAndIdsResult)) {
            throw this._createUnexpectedResultError('object', modelNamesAndIdsResult);
        }
        /** @type {Map<string, number>} */
        const modelIdsByName = new Map();
        /** @type {number[]} */
        const allModelIds = [];
        for (const [modelName, modelId] of Object.entries(modelNamesAndIdsResult)) {
            if (typeof modelId !== 'number' || !Number.isSafeInteger(modelId) || modelId <= 0) { continue; }
            modelIdsByName.set(modelName, modelId);
            allModelIds.push(modelId);
        }

        const queries = [];
        const actionsTargetsList = [];
        /** @type {Map<string, import('anki').NoteId[][]>} */
        const actionsTargetsMap = new Map();
        /** @type {import('anki').NoteId[][]} */
        const allNoteIds = [];

        for (const note of notes) {
            const primaryField = getAnkiNotePrimaryField(note);
            const {checkAllModels} = normalizeAnkiDuplicateScope(note);
            const modelIds = checkAllModels ? allModelIds : [modelIdsByName.get(note.modelName)];
            const duplicateSearchDetails = primaryField === null || modelIds.some((id) => typeof id !== 'number') ?
                null :
                createAnkiNoteNativeDuplicateSearchDetails(note, /** @type {number[]} */ (modelIds));
            if (duplicateSearchDetails === null) {
                allNoteIds.push([]);
                continue;
            }
            const {query} = duplicateSearchDetails;
            let actionsTargets = actionsTargetsMap.get(query);
            if (typeof actionsTargets === 'undefined') {
                actionsTargets = [];
                actionsTargetsList.push(actionsTargets);
                actionsTargetsMap.set(query, actionsTargets);
                queries.push(query);
            }
            /** @type {import('anki').NoteId[]} */
            const noteIds = [];
            allNoteIds.push(noteIds);
            actionsTargets.push(noteIds);
        }

        if (queries.length === 0) { return allNoteIds; }

        let actions;
        let candidates = null;
        const hasEmptyQuery = queries.some((query) => query.length === 0);
        if (queries.length === 1 || hasEmptyQuery) {
            actions = queries.map((query) => ({action: 'findNotes', params: {query}}));
        } else {
            // Find the union once, then constrain each original query to the candidate notes.
            const unionQuery = queries.map((query) => `(${query})`).join(' or ');
            const unionResult = await this._invoke('findNotes', {query: unionQuery}, generation);
            this._assertConnectionGeneration(generation);
            const candidateNoteIds = this._normalizeDuplicateNoteIds(unionResult);
            if (candidateNoteIds.length === 0) { return allNoteIds; }

            candidates = new Set(candidateNoteIds);
            const candidateFilter = `nid:${candidateNoteIds.join(',')}`;
            actions = queries.map((query) => ({
                action: 'findNotes',
                params: {query: `${candidateFilter} (${query})`},
            }));
        }

        const result = await this._invokeMulti(actions, generation);
        this._assertConnectionGeneration(generation);
        // Each response identifies its note solely by its position. A missing
        // row could otherwise turn a later note into the wrong overwrite target.
        if (result.length !== actionsTargetsList.length) {
            throw this._createError('Unexpected number of Anki duplicate search results', result);
        }
        for (let i = 0; i < result.length; ++i) {
            const noteIds = this._normalizeDuplicateNoteIds(result[i], candidates);
            for (const actionsTargets of actionsTargetsList[i]) {
                for (const noteId of noteIds) {
                    actionsTargets.push(noteId);
                }
            }
        }
        return allNoteIds;
    }

    /**
     * @param {import('anki').CardId[]} cardIds
     * @returns {Promise<boolean>}
     */
    async suspendCards(cardIds) {
        if (!this._enabled) { return false; }
        const generation = await this._checkVersion();
        const result = await this._invoke('suspend', {cards: cardIds}, generation);
        this._assertConnectionGeneration(generation);
        return typeof result === 'boolean' && result;
    }

    /**
     * @param {string} query
     * @returns {Promise<import('anki').CardId[]>}
     */
    async findCards(query) {
        if (!this._enabled) { return []; }
        const generation = await this._checkVersion();
        const result = await this._invoke('findCards', {query}, generation);
        this._assertConnectionGeneration(generation);
        return this._normalizeArray(result, -1, 'number');
    }

    /**
     * @param {import('anki').NoteId} noteId
     * @returns {Promise<import('anki').CardId[]>}
     */
    async findCardsForNote(noteId) {
        const generation = this._connectionGeneration;
        const result = await this.findCards(`nid:${noteId}`);
        this._assertConnectionGeneration(generation);
        return result;
    }

    /**
     * Gets information about the AnkiConnect APIs available.
     * @param {string[]} scopes A list of scopes to get information about.
     * @param {?string[]} actions A list of actions to check for
     * @returns {Promise<import('anki').ApiReflectResult>} Information about the APIs.
     */
    async apiReflect(scopes, actions = null) {
        const generation = this._connectionGeneration;
        const result = await this._invoke('apiReflect', {scopes, actions}, generation);
        this._assertConnectionGeneration(generation);
        if (!(typeof result === 'object' && result !== null)) {
            throw this._createUnexpectedResultError('object', result);
        }
        const {scopes: resultScopes, actions: resultActions} = /** @type {import('core').SerializableObject} */ (result);
        const resultScopes2 = /** @type {string[]} */ (this._normalizeArray(resultScopes, -1, 'string', ', field scopes'));
        const resultActions2 = /** @type {string[]} */ (this._normalizeArray(resultActions, -1, 'string', ', field scopes'));
        return {
            scopes: resultScopes2,
            actions: resultActions2,
        };
    }

    /**
     * Checks whether a specific API action exists.
     * @param {string} action The action to check for.
     * @returns {Promise<boolean>} Whether or not the action exists.
     */
    async apiExists(action) {
        const generation = this._connectionGeneration;
        const {actions} = await this.apiReflect(['actions'], [action]);
        this._assertConnectionGeneration(generation);
        return actions.includes(action);
    }

    /**
     * Checks if a specific error object corresponds to an unsupported action.
     * @param {Error} error An error object generated by an API call.
     * @returns {boolean} Whether or not the error indicates the action is not supported.
     */
    isErrorUnsupportedAction(error) {
        if (error instanceof ExtensionError) {
            const {data} = error;
            if (typeof data === 'object' && data !== null && /** @type {import('core').SerializableObject} */ (data).apiError === 'unsupported action') {
                return true;
            }
        }
        return false;
    }

    /**
     * Makes Anki sync.
     * @returns {Promise<?unknown>}
     */
    async makeAnkiSync() {
        if (!this._enabled) { return null; }
        const generation = await this._checkVersion();
        const result = await this._invoke('sync', {}, generation);
        this._assertConnectionGeneration(generation);
        return result === null;
    }

    // Private

    /**
     * @param {unknown} result
     * @param {Set<number>|null} [candidates]
     * @returns {number[]}
     * @throws {ExtensionError} Invalid or unrelated IDs cannot identify an overwrite target.
     */
    _normalizeDuplicateNoteIds(result, candidates = null) {
        const ids = /** @type {number[]} */ (this._normalizeArray(result, -1, 'number'));
        for (const id of ids) {
            if (!Number.isSafeInteger(id) || id <= 0 || (candidates !== null && !candidates.has(id))) {
                throw this._createError('Unexpected Anki duplicate note ID', id);
            }
        }
        return ids;
    }

    /** */
    _invalidateVersionCheck() {
        ++this._connectionGeneration;
        this._connectionIdentity = generateId(16);
        this._remoteVersion = 0;
        this._versionCheckPromise = null;
    }

    /**
     * @param {number} generation
     * @throws {Error} The connection changed while the operation was pending.
     */
    _assertConnectionGeneration(generation) {
        if (generation !== this._connectionGeneration) {
            throw createConnectionChangedError();
        }
    }

    /**
     * @returns {Promise<number>} The generation of the verified connection.
     */
    async _checkVersion() {
        const generation = this._connectionGeneration;
        while (this._remoteVersion < this._localVersion) {
            if (this._versionCheckPromise === null) {
                const promise = this._getVersion(generation);
                this._versionCheckPromise = promise;
                promise
                    .catch(() => {})
                    .finally(() => {
                        if (this._versionCheckPromise === promise) { this._versionCheckPromise = null; }
                    });
            }
            let version;
            try {
                version = await this._versionCheckPromise;
            } catch (error) {
                this._assertConnectionGeneration(generation);
                throw error;
            }
            // Never reissue the caller's operation against a newly selected connection.
            this._assertConnectionGeneration(generation);
            this._remoteVersion = version;
            if (this._remoteVersion < this._localVersion) {
                throw new Error('Extension and plugin versions incompatible');
            }
        }
        return generation;
    }

    /**
     * @param {string} action
     * @param {import('core').SerializableObject} params
     * @param {number} [generation]
     * @returns {Promise<unknown>}
     */
    async _invoke(action, params, generation = this._connectionGeneration) {
        this._assertConnectionGeneration(generation);
        /** @type {import('anki').MessageBody} */
        const body = {action, params, version: this._localVersion};
        if (this._apiKey !== null) { body.key = this._apiKey; }
        let response;
        try {
            if (this._server === null) { throw new Error('Server URL is null'); }
            response = await fetch(this._server, {
                method: 'POST',
                mode: 'cors',
                cache: 'default',
                credentials: 'omit',
                headers: {
                    'Content-Type': 'application/json',
                },
                redirect: 'follow',
                referrerPolicy: 'no-referrer',
                body: JSON.stringify(body),
            });
        } catch (e) {
            this._assertConnectionGeneration(generation);
            const error = new ExtensionError('Anki connection failure');
            error.data = {action, params, originalError: e};
            throw error;
        }

        this._assertConnectionGeneration(generation);
        if (!response.ok) {
            const error = new ExtensionError(`Anki connection error: ${response.status}`);
            error.data = {action, params, status: response.status};
            throw error;
        }

        let responseText = null;
        /** @type {unknown} */
        let result;
        try {
            responseText = await response.text();
            result = parseJson(responseText);
        } catch (e) {
            this._assertConnectionGeneration(generation);
            const error = new ExtensionError('Invalid Anki response');
            error.data = {action, params, status: response.status, responseText, originalError: e};
            throw error;
        }

        this._assertConnectionGeneration(generation);
        if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
            const apiError = /** @type {import('core').SerializableObject} */ (result).error;
            if (typeof apiError !== 'undefined') {
                // eslint-disable-next-line @typescript-eslint/no-base-to-string
                const error = new ExtensionError(`Anki error: ${apiError}`);
                // eslint-disable-next-line @typescript-eslint/no-base-to-string
                error.data = {action, params, status: response.status, apiError: typeof apiError === 'string' ? apiError : `${apiError}`};
                throw error;
            }
        }

        return result;
    }

    /**
     * @param {{action: string, params: import('core').SerializableObject}[]} actions
     * @param {number} [generation]
     * @returns {Promise<unknown[]>}
     */
    async _invokeMulti(actions, generation = this._connectionGeneration) {
        this._assertConnectionGeneration(generation);
        const modifiedActions = this._apiKey !== null ? actions.map((action) => ({...action, key: this._apiKey})) : actions;
        const result = await this._invoke('multi', {actions: modifiedActions}, generation);
        this._assertConnectionGeneration(generation);
        if (!Array.isArray(result)) {
            throw this._createUnexpectedResultError('array', result);
        }
        return result;
    }

    /**
     * @param {number} [generation]
     * @returns {Promise<number>}
     */
    async _getVersion(generation = this._connectionGeneration) {
        const version = await this._invoke('version', {}, generation);
        this._assertConnectionGeneration(generation);
        return typeof version === 'number' ? version : 0;
    }

    /**
     * @param {string} message
     * @param {unknown} data
     * @returns {ExtensionError}
     */
    _createError(message, data) {
        const error = new ExtensionError(message);
        error.data = data;
        return error;
    }

    /**
     * @param {string} expectedType
     * @param {unknown} result
     * @param {string} [context]
     * @returns {ExtensionError}
     */
    _createUnexpectedResultError(expectedType, result, context) {
        return this._createError(`Unexpected type${typeof context === 'string' ? context : ''}: expected ${expectedType}, received ${this._getTypeName(result)}`, result);
    }

    /**
     * @param {unknown} value
     * @returns {string}
     */
    _getTypeName(value) {
        if (value === null) { return 'null'; }
        return Array.isArray(value) ? 'array' : typeof value;
    }

    /**
     * @template [T=unknown]
     * @param {unknown} result
     * @param {number} expectedCount
     * @param {'boolean'|'string'|'number'} type
     * @param {string} [context]
     * @returns {T[]}
     * @throws {Error}
     */
    _normalizeArray(result, expectedCount, type, context) {
        if (!Array.isArray(result)) {
            throw this._createUnexpectedResultError(`${type}[]`, result, context);
        }
        if (expectedCount < 0) {
            expectedCount = result.length;
        } else if (expectedCount !== result.length) {
            throw this._createError(`Unexpected result array size${context}: expected ${expectedCount}, received ${result.length}`, result);
        }
        for (let i = 0; i < expectedCount; ++i) {
            const item = /** @type {unknown} */ (result[i]);
            if (typeof item !== type) {
                throw this._createError(`Unexpected result type at index ${i}${context}: expected ${type}, received ${this._getTypeName(item)}`, result);
            }
        }
        return /** @type {T[]} */ (result);
    }

    /**
     * @param {unknown} result
     * @returns {(?import('anki').NoteInfo)[]}
     * @throws {Error}
     */
    _normalizeNoteInfoArray(result) {
        if (!Array.isArray(result)) {
            throw this._createUnexpectedResultError('array', result, '');
        }
        /** @type {(?import('anki').NoteInfo)[]} */
        const result2 = [];
        for (let i = 0, ii = result.length; i < ii; ++i) {
            const item = /** @type {unknown} */ (result[i]);
            if (item === null || typeof item !== 'object') {
                throw this._createError(`Unexpected result type at index ${i}: expected Notes.NoteInfo, received ${this._getTypeName(item)}`, result);
            }
            const {noteId} = /** @type {{[key: string]: unknown}} */ (item);
            if (typeof noteId !== 'number') {
                result2.push(null);
                continue;
            }

            const {tags, fields, modelName, cards} = /** @type {{[key: string]: unknown}} */ (item);
            if (typeof modelName !== 'string') {
                throw this._createError(`Unexpected result type at index ${i}, field modelName: expected string, received ${this._getTypeName(modelName)}`, result);
            }
            if (!isObjectNotArray(fields)) {
                throw this._createError(`Unexpected result type at index ${i}, field fields: expected object, received ${this._getTypeName(fields)}`, result);
            }
            const tags2 = /** @type {string[]} */ (this._normalizeArray(tags, -1, 'string', ', field tags'));
            const cards2 = /** @type {number[]} */ (this._normalizeArray(cards, -1, 'number', ', field cards'));
            /** @type {{[key: string]: import('anki').NoteFieldInfo}} */
            const fields2 = {};
            for (const [key, fieldInfo] of Object.entries(fields)) {
                if (!isObjectNotArray(fieldInfo)) { continue; }
                const {value, order} = fieldInfo;
                if (typeof value !== 'string' || typeof order !== 'number') { continue; }
                fields2[key] = {value, order};
            }
            /** @type {import('anki').NoteInfo} */
            const item2 = {
                noteId,
                tags: tags2,
                fields: fields2,
                modelName,
                cards: cards2,
                cardsInfo: [],
            };
            result2.push(item2);
        }
        return result2;
    }

    /**
     * Transforms raw AnkiConnect data into the CardInfo type.
     * @param {unknown} result
     * @returns {(?import('anki').CardInfo)[]}
     * @throws {Error}
     */
    _normalizeCardInfoArray(result) {
        if (!Array.isArray(result)) {
            throw this._createUnexpectedResultError('array', result, '');
        }
        /** @type {(?import('anki').CardInfo)[]} */
        const result2 = [];
        for (let i = 0, ii = result.length; i < ii; ++i) {
            const item = /** @type {unknown} */ (result[i]);
            if (item === null || typeof item !== 'object') {
                throw this._createError(`Unexpected result type at index ${i}: expected Cards.CardInfo, received ${this._getTypeName(item)}`, result);
            }
            const {cardId} = /** @type {{[key: string]: unknown}} */ (item);
            if (typeof cardId !== 'number') {
                result2.push(null);
                continue;
            }
            const {note, flags, queue} = /** @type {{[key: string]: unknown}} */ (item);
            if (typeof note !== 'number') {
                result2.push(null);
                continue;
            }

            /** @type {import('anki').CardInfo} */
            const item2 = {
                noteId: note,
                cardId,
                flags: typeof flags === 'number' ? flags : 0,
                cardState: typeof queue === 'number' ? queue : 0,
            };
            result2.push(item2);
        }
        return result2;
    }

    /**
     * @param {unknown} result
     * @param {number} expectedCount
     * @returns {import('anki').CanAddNotesDetail[]}
     * @throws {Error}
     */
    _normalizeCanAddNotesWithErrorDetailArray(result, expectedCount) {
        if (!Array.isArray(result)) {
            throw this._createUnexpectedResultError('array', result, '');
        }
        if (expectedCount !== result.length) {
            throw this._createError(`Unexpected result array size: expected ${expectedCount}, received ${result.length}`, result);
        }
        /** @type {import('anki').CanAddNotesDetail[]} */
        const result2 = [];
        for (let i = 0; i < expectedCount; ++i) {
            const item = /** @type {unknown} */ (result[i]);
            if (item === null || typeof item !== 'object') {
                throw this._createError(`Unexpected result type at index ${i}: expected object, received ${this._getTypeName(item)}`, result);
            }

            const {canAdd, error} = /** @type {{[key: string]: unknown}} */ (item);
            if (typeof canAdd !== 'boolean') {
                throw this._createError(`Unexpected result type at index ${i}, field canAdd: expected boolean, received ${this._getTypeName(canAdd)}`, result);
            }

            const item2 = {
                canAdd: canAdd,
                error: typeof error === 'string' ? error : null,
            };

            result2.push(item2);
        }
        return result2;
    }
}
