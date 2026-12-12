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
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import {parseJson} from '../core/json.js';

const FILE_NAME = 'manabitan-dictionary-import-journal.json';
const JOURNAL_VERSION = 1;
const ARENA_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_CHECKPOINT_FILES = 100000;

// Shards include URI-encoded titles. One supplementary character takes
// twelve ASCII characters, before the shard and lookup index suffixes.
export const MAX_CHECKPOINT_SHARD_NAME_LENGTH = 4096;

export class DictionaryImportJournal {
    /** Creates one serialized journal operation queue. */
    constructor() {
        /** @type {Promise<void>} */
        this._operationTail = Promise.resolve();
    }

    /**
     * @returns {Promise<import('dictionary-import-journal').DictionaryImportJournalRecord|null>}
     */
    read() {
        return this._runExclusive(async () => await this._read());
    }

    /**
     * @returns {Promise<import('dictionary-import-journal').DictionaryImportJournalRecord|null>}
     */
    async _read() {
        const root = await this._getRoot();
        if (root === null) { return null; }
        let handle;
        try {
            handle = await root.getFileHandle(FILE_NAME);
        } catch (error) {
            if (this._isNotFoundError(error)) { return null; }
            throw error;
        }
        const file = await handle.getFile();
        if (file.size <= 0) {
            // The file handle is created before any import mutation begins. A
            // crash before the first writable closes can therefore leave an
            // empty file with no state to roll back.
            // Leave the empty file for the next journal write to replace.
            return null;
        }
        const value = /** @type {unknown} */ (parseJson(await file.text()));
        if (!this._isRecord(value)) {
            throw new Error('Invalid dictionary import journal');
        }
        return value;
    }

    /**
     * @param {import('dictionary-import-journal').DictionaryImportJournalRecord} record
     * @returns {Promise<void>}
     */
    async write(record) {
        if (!this._isRecord(record)) {
            throw new Error('Invalid dictionary import journal record');
        }
        // Freeze the admitted checkpoint bytes before the first asynchronous
        // boundary; callers may otherwise mutate a previously validated record.
        const content = JSON.stringify(record);
        if (!this._isRecord(parseJson(content))) {
            throw new Error('Invalid serialized dictionary import journal record');
        }
        await this._runExclusive(async () => { await this._write(content); });
    }

    /**
     * @param {string} content
     * @returns {Promise<void>}
     */
    async _write(content) {
        const root = await this._getRoot();
        if (root === null) {
            throw new Error('Dictionary import journal requires OPFS');
        }
        const handle = await root.getFileHandle(FILE_NAME, {create: true});
        const writable = await handle.createWritable();
        try {
            await writable.write(content);
            await writable.close();
        } catch (error) {
            const writeError = error instanceof Error ? error : new Error(String(error));
            try {
                await writable.abort(writeError);
            } catch (abortError) {
                throw new AggregateError(
                    [
                        writeError,
                        abortError instanceof Error ? abortError : new Error(String(abortError)),
                    ],
                    'Dictionary import journal write and abort failed',
                );
            }
            throw writeError;
        }
    }

    /**
     * @returns {Promise<void>}
     */
    clear() {
        return this._runExclusive(async () => { await this._clear(); });
    }

    /**
     * @returns {Promise<void>}
     */
    async _clear() {
        const root = await this._getRoot();
        if (root === null) {
            throw new Error('Dictionary import journal requires OPFS');
        }
        try {
            await root.removeEntry(FILE_NAME);
        } catch (error) {
            if (!this._isNotFoundError(error)) { throw error; }
        }
    }

    /**
     * Serialize reads, writes, and clears for this journal instance.
     * Cross-instance ownership remains the database coordinator's responsibility.
     * @template T
     * @param {() => Promise<T>} operation
     * @returns {Promise<T>}
     */
    _runExclusive(operation) {
        const result = this._operationTail.then(operation);
        // Observe failures without hiding them from the operation's caller or
        // poisoning a later explicit recovery attempt.
        this._operationTail = result.then(() => {}, () => {});
        return result;
    }

    /**
     * @returns {Promise<FileSystemDirectoryHandle|null>}
     */
    async _getRoot() {
        if (
            typeof navigator === 'undefined' ||
            !('storage' in navigator) ||
            typeof navigator.storage.getDirectory !== 'function'
        ) {
            return null;
        }
        return await navigator.storage.getDirectory();
    }

    /**
     * @param {unknown} value
     * @returns {value is import('dictionary-import-journal').DictionaryImportJournalRecord}
     */
    _isRecord(value) {
        if (typeof value !== 'object' || value === null) { return false; }
        const record = /** @type {Record<string, unknown>} */ (value);
        return (
            (record.version === JOURNAL_VERSION || record.version === 2) &&
            typeof record.sessionId === 'string' &&
            record.sessionId.length > 0 &&
            record.sessionId.length <= 256 &&
            Number.isSafeInteger(record.createdAt) &&
            /** @type {number} */ (record.createdAt) >= 0 &&
            this._isContentCheckpoint(record.contentCheckpoint) &&
            (record.version !== 2 || /** @type {Record<string, unknown>} */ (record.contentCheckpoint).version === 2) &&
            this._isCheckpoint(record.recordCheckpoint, 'shards')
        );
    }

    /**
     * @param {unknown} value
     * @returns {boolean}
     */
    _isContentCheckpoint(value) {
        if (typeof value !== 'object' || value === null) { return false; }
        const checkpoint = /** @type {Record<string, unknown>} */ (value);
        if (checkpoint.version !== 2) {
            return (typeof checkpoint.version === 'undefined' || checkpoint.version === 1) && this._isCheckpoint(value, 'segments');
        }
        return Number.isSafeInteger(checkpoint.storageEpoch) && /** @type {number} */ (checkpoint.storageEpoch) >= 0 &&
        Number.isSafeInteger(checkpoint.logicalHighWater) && /** @type {number} */ (checkpoint.logicalHighWater) >= 0 &&
        typeof checkpoint.arenaNamespace === 'string' && checkpoint.arenaNamespace.length <= 96 && ARENA_IDENTIFIER.test(checkpoint.arenaNamespace) &&
        Array.isArray(checkpoint.segments) && checkpoint.segments.length === 0;
    }

    /**
     * @param {unknown} value
     * @param {'segments'|'shards'} key
     * @returns {boolean}
     */
    _isCheckpoint(value, key) {
        if (typeof value !== 'object' || value === null) { return false; }
        const checkpoint = /** @type {Record<string, unknown>} */ (value);
        const files = checkpoint[key];
        if (!Array.isArray(files) || files.length > MAX_CHECKPOINT_FILES) { return false; }
        const maxNameLength = key === 'shards' ? MAX_CHECKPOINT_SHARD_NAME_LENGTH : 512;
        const names = new Set();
        for (const file of files) {
            if (typeof file !== 'object' || file === null) { return false; }
            /** @type {unknown} */
            const checkpointFileValue = file;
            const checkpointFile = /** @type {Record<string, unknown>} */ (checkpointFileValue);
            const fileName = checkpointFile.fileName;
            const fileLength = checkpointFile.fileLength;
            if (
                typeof fileName !== 'string' ||
                fileName.length === 0 ||
                fileName.length > maxNameLength ||
                fileName === '.' ||
                fileName === '..' ||
                /[/\\\0]/.test(fileName) ||
                names.has(fileName) ||
                !Number.isSafeInteger(fileLength) ||
                /** @type {number} */ (fileLength) < 0
            ) {
                return false;
            }
            names.add(fileName);
        }
        return true;
    }

    /**
     * @param {unknown} error
     * @returns {boolean}
     */
    _isNotFoundError(error) {
        return (
            (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'NotFoundError') ||
            (error instanceof Error && error.name === 'NotFoundError')
        );
    }
}

/**
 * @returns {string}
 * @throws {Error} If cryptographic randomness is unavailable.
 */
export function createDictionaryImportSessionId() {
    if (typeof crypto === 'undefined') {
        throw new Error('Dictionary import session IDs require cryptographic randomness');
    }
    if (typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    if (typeof crypto.getRandomValues !== 'function') {
        throw new Error('Dictionary import session IDs require cryptographic randomness');
    }

    // Preserve UUID-shaped opaque IDs in browsers without randomUUID, using
    // only the cryptographic source already required for OPFS imports.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
