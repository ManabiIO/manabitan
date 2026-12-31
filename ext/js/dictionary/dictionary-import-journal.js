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
const JOURNAL_FRAME_MAGIC = Uint8Array.from([0x4d, 0x42, 0x4a, 0x31]); // "MBJ1"
const JOURNAL_FRAME_HEADER_BYTES = 16;
const JOURNAL_FRAME_STATE_OFFSET = 4;
const JOURNAL_FRAME_LENGTH_OFFSET = 8;
const JOURNAL_FRAME_CRC_OFFSET = 12;
const JOURNAL_FRAME_STATE_UNCOMMITTED = 0;
const JOURNAL_FRAME_STATE_COMMITTED = 1;
const JOURNAL_TEXT_ENCODER = new TextEncoder();
const JOURNAL_TEXT_DECODER = new TextDecoder('utf-8', {fatal: true});
const JOURNAL_CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; ++i) {
        let crc = i;
        for (let bit = 0; bit < 8; ++bit) {
            crc = (crc & 1) !== 0 ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
        }
        table[i] = crc >>> 0;
    }
    return table;
})();

/**
 * @param {Uint8Array} bytes
 * @returns {number}
 */
function computeJournalCrc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.byteLength; ++i) {
        crc = JOURNAL_CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}
const JOURNAL_VERSION = 1;
const ARENA_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_CHECKPOINT_FILES = 100000;

// Shards include URI-encoded titles. One supplementary character takes
// twelve ASCII characters, before the shard and lookup index suffixes.
export const MAX_CHECKPOINT_SHARD_NAME_LENGTH = 4096;

/**
 * Truncation can extend a short file with zeroes. Check every committed prefix
 * before touching any files and keep only handles that need a shorter extent.
 * @param {FileSystemDirectoryHandle} directory
 * @param {Map<string, number>} lengths
 * @param {'term-content'|'term-record'} store
 * @returns {Promise<Map<FileSystemFileHandle, number>>}
 */
export async function inspectImportCheckpointFiles(directory, lengths, store) {
    /** @type {Map<FileSystemFileHandle, number>} */
    const grown = new Map();
    for (const [name, length] of lengths) {
        const handle = await directory.getFileHandle(name);
        const size = (await handle.getFile()).size;
        if (!Number.isSafeInteger(size) || size < length) {
            throw new Error(`Cannot restore missing ${store} bytes for ${name}`);
        }
        if (size > length) { grown.set(handle, length); }
    }
    return grown;
}

/**
 * Restore append-only files after the owning store has drained its writers.
 * Rewriting unchanged files can exhaust quota and invalidate live snapshots.
 * @param {FileSystemDirectoryHandle} directory
 * @param {Map<string, number>} lengths
 * @param {string[]} currentNames
 * @param {'term-content'|'term-record'} store
 * @returns {Promise<void>}
 */
export async function restoreImportCheckpointFiles(directory, lengths, currentNames, store) {
    const message = `Failed to roll back ${store} import storage`;
    let grown;
    try {
        grown = await inspectImportCheckpointFiles(directory, lengths, store);
    } catch (error) {
        throw new AggregateError([error], message);
    }
    /** @type {unknown[]} */
    const errors = [];
    // Free space from unpublished files before opening any swap files.
    for (const name of currentNames) {
        if (lengths.has(name)) { continue; }
        try {
            await directory.removeEntry(name);
        } catch (error) {
            errors.push(error);
        }
    }
    for (const [handle, length] of grown) {
        let writable;
        try {
            writable = await handle.createWritable({keepExistingData: length > 0});
            await writable.truncate(length);
            await writable.close();
        } catch (error) {
            errors.push(error);
            try {
                await writable?.abort(error);
            } catch (abortError) {
                errors.push(abortError);
            }
        }
    }
    // Reopen even unchanged files to confirm the final durable lengths.
    for (const [name, length] of lengths) {
        try {
            const handle = await directory.getFileHandle(name);
            if ((await handle.getFile()).size !== length) {
                throw new Error(`Cannot restore missing ${store} bytes for ${name}`);
            }
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length > 0) { throw new AggregateError(errors, message); }
}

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
        const bytes = new Uint8Array(await file.arrayBuffer());
        /** @type {Uint8Array} */
        let jsonBytes = bytes;
        if (bytes.byteLength < JOURNAL_FRAME_MAGIC.byteLength) {
            let matchesMagicPrefix = true;
            for (let i = 0; i < bytes.byteLength; ++i) {
                if (bytes[i] !== JOURNAL_FRAME_MAGIC[i]) {
                    matchesMagicPrefix = false;
                    break;
                }
            }
            if (matchesMagicPrefix) {
                // Torn uncommitted MBJ1 header written before any import mutation began.
                return null;
            }
        } else if (
            bytes[0] === JOURNAL_FRAME_MAGIC[0] &&
            bytes[1] === JOURNAL_FRAME_MAGIC[1] &&
            bytes[2] === JOURNAL_FRAME_MAGIC[2] &&
            bytes[3] === JOURNAL_FRAME_MAGIC[3]
        ) {
            if (bytes.byteLength < JOURNAL_FRAME_HEADER_BYTES) {
                const stateEnd = Math.min(bytes.byteLength, JOURNAL_FRAME_STATE_OFFSET + 4);
                for (let i = JOURNAL_FRAME_STATE_OFFSET; i < stateEnd; ++i) {
                    if (bytes[i] !== 0) {
                        throw new Error('Invalid dictionary import journal');
                    }
                }
                return null;
            }
            const headerView = new DataView(bytes.buffer, bytes.byteOffset, JOURNAL_FRAME_HEADER_BYTES);
            const commitState = headerView.getUint32(JOURNAL_FRAME_STATE_OFFSET, true);
            if (commitState === JOURNAL_FRAME_STATE_UNCOMMITTED) {
                // Initial SyncAccessHandle write did not reach commit before crash;
                // no import mutation could have started yet.
                return null;
            }
            if (commitState !== JOURNAL_FRAME_STATE_COMMITTED) {
                throw new Error('Invalid dictionary import journal');
            }
            const payloadLength = headerView.getUint32(JOURNAL_FRAME_LENGTH_OFFSET, true);
            const expectedCrc = headerView.getUint32(JOURNAL_FRAME_CRC_OFFSET, true);
            if (bytes.byteLength !== JOURNAL_FRAME_HEADER_BYTES + payloadLength) {
                throw new Error('Invalid dictionary import journal');
            }
            jsonBytes = bytes.subarray(JOURNAL_FRAME_HEADER_BYTES, JOURNAL_FRAME_HEADER_BYTES + payloadLength);
            if (computeJournalCrc32(jsonBytes) !== expectedCrc) {
                throw new Error('Invalid dictionary import journal');
            }
        }
        const value = /** @type {unknown} */ (parseJson(JOURNAL_TEXT_DECODER.decode(jsonBytes)));
        if (!this._isRecord(value)) {
            throw new Error('Invalid dictionary import journal');
        }
        return value;
    }

    /**
     * Opens a SyncAccessHandle if supported, returning null on NotSupportedError.
     * @param {FileSystemFileHandle} handle
     * @returns {Promise<FileSystemSyncAccessHandle|null>}
     */
    async _openSyncAccessHandle(handle) {
        if (typeof handle.createSyncAccessHandle !== 'function') {
            return null;
        }
        try {
            return await handle.createSyncAccessHandle();
        } catch (error) {
            if (error instanceof Error && error.name === 'NotSupportedError') {
                return null;
            }
            throw error;
        }
    }

    /**
     * Pre-opens a fresh empty journal SyncAccessHandle so import setup can
     * overlap OPFS handle acquisition with checkpointing and content-writer
     * reservation before committing any journal bytes.
     * @returns {Promise<{access: FileSystemSyncAccessHandle, closed: boolean, close: () => void}|null>}
     */
    async prepareFreshWrite() {
        return await this._runExclusive(async () => {
            const root = await this._getRoot();
            if (root === null) { return null; }
            const handle = await root.getFileHandle(FILE_NAME, {create: true});
            const access = await this._openSyncAccessHandle(handle);
            if (access === null) { return null; }
            let size;
            try {
                size = access.getSize();
            } catch (error) {
                try {
                    access.close();
                } catch (_) { /* Best-effort close on getSize error. */ }
                throw error;
            }
            if (size !== 0) {
                try {
                    access.close();
                } catch (_) { /* Best-effort close on non-empty journal. */ }
                return null;
            }
            const prepared = {
                access,
                closed: false,
                close: () => {
                    if (prepared.closed) { return; }
                    prepared.closed = true;
                    access.close();
                },
            };
            return prepared;
        });
    }

    /**
     * @param {import('dictionary-import-journal').DictionaryImportJournalRecord} record
     * @param {{access: FileSystemSyncAccessHandle, closed: boolean, close: () => void}|null} [preparedWrite]
     * @returns {Promise<void>}
     */
    async write(record, preparedWrite = null) {
        /** @type {string} */
        let content;
        try {
            if (!this._isRecord(record)) {
                throw new Error('Invalid dictionary import journal record');
            }
            // Freeze the admitted checkpoint bytes before the first asynchronous
            // boundary; callers may otherwise mutate a previously validated record.
            content = JSON.stringify(record);
            if (!this._isRecord(parseJson(content))) {
                throw new Error('Invalid serialized dictionary import journal record');
            }
        } catch (error) {
            if (preparedWrite !== null) {
                try { preparedWrite.close(); } catch (_) { /* NOP */ }
            }
            throw error;
        }
        await this._runExclusive(async () => { await this._write(content, preparedWrite); });
    }

    /**
     * @param {string} content
     * @param {{access: FileSystemSyncAccessHandle, closed: boolean, close: () => void}|null} [preparedWrite]
     * @returns {Promise<void>}
     */
    async _write(content, preparedWrite = null) {
        if (
            preparedWrite !== null &&
            !preparedWrite.closed &&
            this._writeFreshWithSyncAccessHandle(preparedWrite.access, content, () => { preparedWrite.closed = true; })
        ) {
            return;
        }
        const root = await this._getRoot();
        if (root === null) {
            throw new Error('Dictionary import journal requires OPFS');
        }
        const handle = await root.getFileHandle(FILE_NAME, {create: true});
        if (await this._tryWriteFreshWithSyncAccess(handle, content)) {
            return;
        }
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
     * Writes a fresh empty journal via SyncAccessHandle to avoid temp swap-file
     * overhead on normal imports while falling back to createWritable() for
     * atomic replacement of non-empty files or unsupported environments.
     * @param {FileSystemFileHandle} handle
     * @param {string} content
     * @returns {Promise<boolean>}
     */
    async _tryWriteFreshWithSyncAccess(handle, content) {
        const access = await this._openSyncAccessHandle(handle);
        if (access === null) { return false; }
        return this._writeFreshWithSyncAccessHandle(access, content);
    }

    /**
     * @param {FileSystemSyncAccessHandle} access
     * @param {Uint8Array} bytes
     * @param {number} startOffset
     * @param {string} errorMessage
     * @throws {Error} On short or invalid SyncAccessHandle write progress.
     */
    _writeAllSyncAccess(access, bytes, startOffset, errorMessage) {
        let offset = 0;
        while (offset < bytes.byteLength) {
            const view = offset === 0 ? bytes : bytes.subarray(offset);
            const written = access.write(view, {at: startOffset + offset});
            if (!Number.isSafeInteger(written) || written <= 0 || written > view.byteLength) {
                throw new Error(errorMessage);
            }
            offset += written;
        }
    }

    /**
     * @param {FileSystemSyncAccessHandle} access
     * @param {string} content
     * @param {(() => void)|null} [onClosed]
     * @returns {boolean}
     * @throws {Error} When writing, flushing, or closing the handle fails.
     */
    _writeFreshWithSyncAccessHandle(access, content, onClosed = null) {
        let wrote = false;
        let wroteAnyBytes = false;
        let writeError = null;
        try {
            if (access.getSize() !== 0) {
                return false;
            }
            const payload = JOURNAL_TEXT_ENCODER.encode(content);
            const frame = new Uint8Array(JOURNAL_FRAME_HEADER_BYTES + payload.byteLength);
            frame.set(JOURNAL_FRAME_MAGIC, 0);
            const headerView = new DataView(frame.buffer, frame.byteOffset, JOURNAL_FRAME_HEADER_BYTES);
            headerView.setUint32(JOURNAL_FRAME_STATE_OFFSET, JOURNAL_FRAME_STATE_UNCOMMITTED, true);
            headerView.setUint32(JOURNAL_FRAME_LENGTH_OFFSET, payload.byteLength, true);
            headerView.setUint32(JOURNAL_FRAME_CRC_OFFSET, computeJournalCrc32(payload), true);
            frame.set(payload, JOURNAL_FRAME_HEADER_BYTES);
            wroteAnyBytes = true;
            this._writeAllSyncAccess(access, frame, 0, 'Short SyncAccessHandle write for dictionary import journal');
            if (access.getSize() !== frame.byteLength) {
                throw new Error('Dictionary import journal SyncAccessHandle size mismatch');
            }
            // Phase 1 barrier: flush full payload and CRC32 while state is UNCOMMITTED.
            access.flush();
            // Phase 2 commit: flip commit state word from 0 -> 1 and flush.
            const commitWord = new Uint8Array(4);
            new DataView(commitWord.buffer).setUint32(0, JOURNAL_FRAME_STATE_COMMITTED, true);
            this._writeAllSyncAccess(access, commitWord, JOURNAL_FRAME_STATE_OFFSET, 'Short SyncAccessHandle commit write for dictionary import journal');
            access.flush();
            wrote = true;
        } catch (error) {
            writeError = error instanceof Error ? error : new Error(String(error));
            if (wroteAnyBytes) {
                try {
                    access.truncate(0);
                    access.flush();
                } catch (_) { /* Best-effort cleanup of partial fresh journal. */ }
            }
        } finally {
            try {
                onClosed?.();
                access.close();
            } catch (error) {
                if (writeError === null) {
                    writeError = error instanceof Error ? error : new Error(String(error));
                }
            }
        }
        if (writeError !== null) { throw writeError; }
        return wrote;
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
