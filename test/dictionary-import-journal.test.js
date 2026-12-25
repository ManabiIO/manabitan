/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {describe, expect, test, vi} from 'vitest';
import {createDictionaryImportSessionId, DictionaryImportJournal} from '../ext/js/dictionary/dictionary-import-journal.js';

describe('DictionaryImportJournal', () => {
    /** @returns {import('dictionary-import-journal').DictionaryImportJournalRecord} */
    const createRecord = () => ({
        version: /** @type {1} */ (1),
        sessionId: 'session-id',
        contentCheckpoint: {
            segments: [{fileName: 'manabitan-term-content.bin', fileLength: 1024}],
        },
        recordCheckpoint: {
            shards: [
                {fileName: 'dict-JMdict.mbtr', fileLength: 2048},
                {fileName: 'dict-JMdict.mbtr.mbti', fileLength: 512},
            ],
        },
        createdAt: 1234,
    });

    test('uses randomUUID when the platform provides it', () => {
        const randomUUID = vi.fn(() => 'secure-session-id');
        vi.stubGlobal('crypto', {randomUUID});
        try {
            expect(createDictionaryImportSessionId()).toBe('secure-session-id');
            expect(randomUUID).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('uses cryptographic random bytes when randomUUID is unavailable', () => {
        let nextByte = 0;
        const getRandomValues = vi.fn((bytes) => {
            for (let i = 0; i < bytes.length; ++i) {
                bytes[i] = nextByte++ & 0xff;
            }
            return bytes;
        });
        vi.stubGlobal('crypto', {getRandomValues});
        try {
            const first = createDictionaryImportSessionId();
            const second = createDictionaryImportSessionId();
            expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            expect(second).not.toBe(first);
            expect(getRandomValues).toHaveBeenCalledTimes(2);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test.each([
        ['crypto is unavailable', undefined],
        ['cryptographic byte generation is unavailable', {}],
    ])('fails closed when %s', (_name, cryptoValue) => {
        vi.stubGlobal('crypto', cryptoValue);
        try {
            expect(createDictionaryImportSessionId).toThrow('require cryptographic randomness');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('accepts complete checkpoints including lookup sidecars', () => {
        const journal = new DictionaryImportJournal();
        expect(Reflect.get(journal, '_isRecord').call(journal, createRecord())).toBe(true);
    });

    test('accepts encoded supplementary dictionary names and their lookup indexes', () => {
        const journal = new DictionaryImportJournal();
        const record = createRecord();
        const name = `dict-${encodeURIComponent('𠮷'.repeat(256))}.mbtr`;
        record.recordCheckpoint.shards[0].fileName = name;
        record.recordCheckpoint.shards[1].fileName = name + '.mbti';
        expect(journal._isRecord(record)).toBe(true);
    });

    /** @type {Array<[string, (record: ReturnType<typeof createRecord>) => void]>} */
    const invalidRecords = [
        ['oversized shard name', (record) => { record.recordCheckpoint.shards[0].fileName = 'a'.repeat(4097); }],
        ['oversized segment name', (record) => { record.contentCheckpoint.segments[0].fileName = 'a'.repeat(513); }],
        ['unsafe length', (record) => { record.recordCheckpoint.shards[0].fileLength = Number.MAX_SAFE_INTEGER + 1; }],
        ['negative length', (record) => { record.contentCheckpoint.segments[0].fileLength = -1; }],
        ['duplicate file', (record) => { record.recordCheckpoint.shards.push({...record.recordCheckpoint.shards[0]}); }],
        ['path separator', (record) => { record.recordCheckpoint.shards[0].fileName = '../dict.mbtr'; }],
        ['missing creation time', (record) => { delete /** @type {{createdAt?: number}} */ (record).createdAt; }],
    ];
    test.each(invalidRecords)('rejects %s', (_name, mutate) => {
        const journal = new DictionaryImportJournal();
        const record = createRecord();
        mutate(record);
        expect(Reflect.get(journal, '_isRecord').call(journal, record)).toBe(false);
    });

    test('reads an empty journal without removing it and replaces it on the next write', async () => {
        let content = '';
        const removeEntry = vi.fn(async () => { throw new DOMException('Temporarily locked', 'NotAllowedError'); });
        const handle = {
            getFile: async () => new Blob([content]),
            createWritable: async () => ({
                write: async (/** @type {string} */ value) => { content = value; },
                close: async () => {},
            }),
        };
        vi.stubGlobal('navigator', {
            storage: {getDirectory: async () => ({getFileHandle: async () => handle, removeEntry})},
        });
        try {
            const journal = new DictionaryImportJournal();
            await expect(journal.read()).resolves.toBeNull();
            expect(removeEntry).not.toHaveBeenCalled();
            const record = createRecord();
            await journal.write(record);
            await expect(journal.read()).resolves.toEqual(record);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('refuses to start an unjournaled import without OPFS', async () => {
        vi.stubGlobal('navigator', {});
        try {
            await expect(new DictionaryImportJournal().write(createRecord()))
                .rejects.toThrow('Dictionary import journal requires OPFS');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('aborts rather than commits a failed journal write', async () => {
        const writeError = new Error('quota exhausted');
        const writable = {
            write: vi.fn().mockRejectedValue(writeError),
            abort: vi.fn(async () => {}),
            close: vi.fn(async () => {}),
        };
        vi.stubGlobal('navigator', {
            storage: {
                getDirectory: vi.fn(async () => ({
                    getFileHandle: vi.fn(async () => ({
                        createWritable: vi.fn(async () => writable),
                    })),
                })),
            },
        });
        try {
            await expect(new DictionaryImportJournal().write(createRecord()))
                .rejects.toThrow('quota exhausted');
            expect(writable.abort).toHaveBeenCalledWith(writeError);
            expect(writable.close).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('aborts when committing a journal writable fails', async () => {
        const closeError = new Error('commit failed');
        const writable = {
            write: vi.fn(async () => {}),
            abort: vi.fn(async () => {}),
            close: vi.fn().mockRejectedValue(closeError),
        };
        vi.stubGlobal('navigator', {
            storage: {
                getDirectory: vi.fn(async () => ({
                    getFileHandle: vi.fn(async () => ({
                        createWritable: vi.fn(async () => writable),
                    })),
                })),
            },
        });
        try {
            await expect(new DictionaryImportJournal().write(createRecord()))
                .rejects.toThrow('commit failed');
            expect(writable.abort).toHaveBeenCalledWith(closeError);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('writes a fresh empty journal through SyncAccessHandle when available', async () => {
        let persisted = new Uint8Array(0);
        const createWritable = vi.fn();
        const flush = vi.fn();
        const close = vi.fn();
        const handle = {
            getFile: async () => new Blob([persisted]),
            createWritable,
            createSyncAccessHandle: vi.fn(async () => ({
                getSize: () => persisted.byteLength,
                write: (/** @type {Uint8Array} */ bytes, /** @type {{at?: number}} */ options = {}) => {
                    const at = options.at ?? 0;
                    const next = new Uint8Array(Math.max(persisted.byteLength, at + bytes.byteLength));
                    next.set(persisted);
                    next.set(bytes, at);
                    persisted = next;
                    return bytes.byteLength;
                },
                truncate: (/** @type {number} */ size) => { persisted = persisted.slice(0, size); },
                flush,
                close,
            })),
        };
        vi.stubGlobal('navigator', {
            storage: {getDirectory: async () => ({getFileHandle: async () => handle})},
        });
        try {
            const journal = new DictionaryImportJournal();
            const record = createRecord();
            await journal.write(record);
            expect(createWritable).not.toHaveBeenCalled();
            expect(flush).toHaveBeenCalledTimes(2);
            expect(close).toHaveBeenCalledOnce();
            await expect(journal.read()).resolves.toEqual(record);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('falls back to createWritable when replacing a non-empty journal', async () => {
        let content = '{"stale":true}';
        const close = vi.fn();
        const createWritable = vi.fn(async () => ({
            write: async (/** @type {string} */ value) => { content = value; },
            close: async () => {},
        }));
        const handle = {
            getFile: async () => new Blob([content]),
            createWritable,
            createSyncAccessHandle: vi.fn(async () => ({
                getSize: () => content.length,
                write: vi.fn(),
                truncate: vi.fn(),
                flush: vi.fn(),
                close,
            })),
        };
        vi.stubGlobal('navigator', {
            storage: {getDirectory: async () => ({getFileHandle: async () => handle})},
        });
        try {
            const journal = new DictionaryImportJournal();
            const record = createRecord();
            await journal.write(record);
            expect(close).toHaveBeenCalledOnce();
            expect(createWritable).toHaveBeenCalledOnce();
            await expect(journal.read()).resolves.toEqual(record);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('reuses a pre-opened fresh SyncAccessHandle across prepareFreshWrite and write', async () => {
        let persisted = new Uint8Array(0);
        const createWritable = vi.fn();
        const flush = vi.fn();
        const close = vi.fn();
        const createSyncAccessHandle = vi.fn(async () => ({
            getSize: () => persisted.byteLength,
            write: (/** @type {Uint8Array} */ bytes, /** @type {{at?: number}} */ options = {}) => {
                const at = options.at ?? 0;
                const next = new Uint8Array(Math.max(persisted.byteLength, at + bytes.byteLength));
                next.set(persisted);
                next.set(bytes, at);
                persisted = next;
                return bytes.byteLength;
            },
            truncate: (/** @type {number} */ size) => { persisted = persisted.slice(0, size); },
            flush,
            close,
        }));
        const handle = {
            getFile: async () => new Blob([persisted]),
            createWritable,
            createSyncAccessHandle,
        };
        vi.stubGlobal('navigator', {
            storage: {getDirectory: async () => ({getFileHandle: async () => handle})},
        });
        try {
            const journal = new DictionaryImportJournal();
            const prepared = await journal.prepareFreshWrite();
            expect(prepared).not.toBeNull();
            expect(createSyncAccessHandle).toHaveBeenCalledOnce();
            const record = createRecord();
            await journal.write(record, prepared);
            expect(createSyncAccessHandle).toHaveBeenCalledOnce();
            expect(createWritable).not.toHaveBeenCalled();
            expect(flush).toHaveBeenCalledTimes(2);
            expect(close).toHaveBeenCalledOnce();
            expect(prepared?.closed).toBe(true);
            await expect(journal.read()).resolves.toEqual(record);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('closes prepared SyncAccessHandle when record serialization throws before write', async () => {
        const close = vi.fn();
        const prepared = /** @type {{access: FileSystemSyncAccessHandle, closed: boolean, close: () => void}} */ ({
            access: /** @type {FileSystemSyncAccessHandle} */ (/** @type {unknown} */ ({})),
            closed: false,
            close: () => {
                prepared.closed = true;
                close();
            },
        });
        const record = /** @type {import('dictionary-import-journal').DictionaryImportJournalRecord} */ (/** @type {unknown} */ ({
            ...createRecord(),
            toJSON() { throw new Error('serialization boom'); },
        }));
        const journal = new DictionaryImportJournal();
        await expect(journal.write(record, prepared)).rejects.toThrow('serialization boom');
        expect(close).toHaveBeenCalledOnce();
        expect(prepared.closed).toBe(true);
    });

    test('_writeFreshWithSyncAccessHandle does not truncate an existing file if getSize throws before write', () => {
        const truncate = vi.fn();
        const flush = vi.fn();
        const close = vi.fn();
        const access = /** @type {FileSystemSyncAccessHandle} */ (/** @type {unknown} */ ({
            getSize: () => { throw new Error('transient getSize failure'); },
            write: vi.fn(),
            truncate,
            flush,
            close,
        }));
        const journal = new DictionaryImportJournal();
        expect(() => journal._writeFreshWithSyncAccessHandle(access, '{}')).toThrow('transient getSize failure');
        expect(truncate).not.toHaveBeenCalled();
        expect(flush).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledOnce();
    });

    test('treats torn uncommitted MBJ1 fresh writes as absent while rejecting corrupted committed MBJ1 journals', async () => {
        /** @type {Uint8Array} */
        let persisted = new Uint8Array(0);
        const handle = {
            getFile: async () => new Blob([persisted]),
            createSyncAccessHandle: vi.fn(async () => ({
                getSize: () => persisted.byteLength,
                write: (/** @type {Uint8Array} */ bytes, /** @type {{at?: number}} */ options = {}) => {
                    const at = options.at ?? 0;
                    const next = new Uint8Array(Math.max(persisted.byteLength, at + bytes.byteLength));
                    next.set(persisted);
                    next.set(bytes, at);
                    persisted = next;
                    return bytes.byteLength;
                },
                truncate: (/** @type {number} */ size) => { persisted = persisted.slice(0, size); },
                flush: vi.fn(),
                close: vi.fn(),
            })),
        };
        vi.stubGlobal('navigator', {
            storage: {getDirectory: async () => ({getFileHandle: async () => handle})},
        });
        try {
            const journal = new DictionaryImportJournal();
            const record = createRecord();
            await journal.write(record);
            const committedCopy = new Uint8Array(persisted);
            expect(committedCopy.byteLength).toBeGreaterThan(16);

            // 1) Torn <4-byte magic prefix from a mid-write crash returns null (not wedged).
            persisted = committedCopy.slice(0, 3);
            await expect(journal.read()).resolves.toBeNull();

            // 2) Torn uncommitted MBJ1 frame (state === 0) returns null (both >= 16 bytes and 5..15 bytes).
            const uncommitted = new Uint8Array(committedCopy);
            new DataView(uncommitted.buffer).setUint32(4, 0, true);
            persisted = uncommitted.slice(0, uncommitted.byteLength - 10);
            await expect(journal.read()).resolves.toBeNull();
            persisted = uncommitted.slice(0, 8);
            await expect(journal.read()).resolves.toBeNull();

            // 2b) Truncated 5..15 byte MBJ1 header with non-zero state byte (e.g. committed state=1) must throw.
            persisted = committedCopy.slice(0, 8);
            await expect(journal.read()).rejects.toThrow('Invalid dictionary import journal');

            // 3) Committed MBJ1 frame with flipped payload bit (CRC mismatch) must throw.
            const badCrc = new Uint8Array(committedCopy);
            badCrc[badCrc.byteLength - 1] ^= 0x01;
            persisted = badCrc;
            await expect(journal.read()).rejects.toThrow('Invalid dictionary import journal');

            // 4) Committed MBJ1 frame truncated on disk must throw.
            persisted = committedCopy.slice(0, committedCopy.byteLength - 1);
            await expect(journal.read()).rejects.toThrow('Invalid dictionary import journal');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
