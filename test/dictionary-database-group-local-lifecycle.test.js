/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';

/** @returns {PromiseWithResolvers<void>} */
function deferred() {
    return Promise.withResolvers();
}

/**
 * Uses actual lifecycle transitions and queue ownership. Storage methods are
 * independent completion witnesses, so no OPFS or SQLite setup is necessary.
 * @returns {{database: DictionaryDatabase, runOwner: (operation: () => Promise<void>) => Promise<void>, rollback: ReturnType<typeof vi.fn>, endContent: ReturnType<typeof vi.fn>, endRecords: ReturnType<typeof vi.fn>, endSessions: ReturnType<typeof vi.fn>}}
 */
function createDatabase() {
    const database = new DictionaryDatabase();
    database.setImportOptimizationFlags({experimentalGroupLocalContentDedup: true});
    Reflect.set(database, '_db', {exec: vi.fn(), close: vi.fn()});
    Reflect.get(database, '_beginBulkImportLifecycle').call(database);
    const rollback = vi.fn(async () => true);
    const endContent = vi.fn(async () => {});
    const endRecords = vi.fn(async () => {});
    const endSessions = vi.fn(async () => {});
    Reflect.set(database, '_rollbackBulkImport', rollback);
    Reflect.set(database, '_rollbackBulkImportSqlite', () => true);
    Reflect.set(database, '_restoreRuntimeAfterBulkImportFailure', () => {});
    Reflect.set(database, '_quarantineBulkImportConnection', () => {});
    Reflect.set(database, '_createIndexesSql', () => []);
    Reflect.set(database, '_clearBulkImportRuntimeCaches', () => {});
    Reflect.set(database, '_applyRuntimePragmas', () => {});
    Reflect.set(database, '_closeBulkImportBlockSession', () => {});
    Reflect.set(database, '_endBulkImportStoreSessions', endSessions);
    const content = Reflect.get(database, '_termContentStore');
    const records = Reflect.get(database, '_termRecordStore');
    Reflect.set(content, 'endImportSession', endContent);
    Reflect.set(content, 'getLastEndImportSessionMetrics', () => null);
    Reflect.set(records, 'endImportSession', endRecords);
    Reflect.set(records, 'getLastEndImportSessionMetrics', () => null);
    /** @param {() => Promise<void>} operation @returns {Promise<void>} */
    const runOwner = async (operation) => {
        await Reflect.get(database, '_withGroupLocalContentDedupOwner').call(database, operation);
    };
    return {database, runOwner, rollback, endContent, endRecords, endSessions};
}

/** @param {DictionaryDatabase} database */
function expectIdle(database) {
    expect(Reflect.get(database, '_bulkImportState')).toBe('idle');
    expect(Reflect.get(database, '_groupLocalContentDedupTail')).toBeNull();
    expect(Reflect.get(database, '_groupLocalContentDedupPolicy')).toBeNull();
    expect(Reflect.get(database, '_groupLocalContentDedupClosing')).toBe(false);
}

describe('group-local content ownership lifecycle', () => {
    test('claims finish admission before waiting and rejects a later queued write', async () => {
        const {database, runOwner, endContent} = createDatabase();
        const gate = deferred();
        const first = runOwner(async () => { await gate.promise; });
        const finishing = database.finishBulkImport();
        await vi.waitFor(() => expect(Reflect.get(database, '_bulkImportState')).toBe('finalizing'));
        const later = vi.fn(async () => {});
        try {
            await expect(runOwner(later)).rejects.toThrow('finalization');
            expect(later).not.toHaveBeenCalled();
            expect(endContent).not.toHaveBeenCalled();
        } finally {
            gate.resolve();
            await Promise.all([first, finishing]);
        }
        expect(endContent).toHaveBeenCalledOnce();
        expectIdle(database);
    });

    test('drains every already queued owner before finishing storage', async () => {
        const {database, runOwner, endContent, endRecords} = createDatabase();
        const a = deferred();
        const b = deferred();
        const secondStarted = deferred();
        const first = runOwner(async () => { await a.promise; });
        const second = runOwner(async () => {
            secondStarted.resolve();
            await b.promise;
        });
        const finishing = database.finishBulkImport();
        try {
            await vi.waitFor(() => expect(Reflect.get(database, '_bulkImportState')).toBe('finalizing'));
            a.resolve();
            await first;
            await secondStarted.promise;
            expect(endContent).not.toHaveBeenCalled();
            expect(endRecords).not.toHaveBeenCalled();
        } finally {
            a.resolve();
            b.resolve();
            await Promise.all([first, second, finishing]);
        }
        expect(endContent).toHaveBeenCalledOnce();
        expect(endRecords).toHaveBeenCalledOnce();
        expectIdle(database);
    });

    test('propagates predecessor failure to finish, skips queued work and permits the next import', async () => {
        const {database, runOwner, rollback, endContent} = createDatabase();
        const gate = deferred();
        const failure = new Error('queued predecessor failed');
        const secondOperation = vi.fn(async () => {});
        const first = runOwner(async () => { await gate.promise; });
        const second = runOwner(secondOperation);
        const finishing = database.finishBulkImport();
        const observed = Promise.allSettled([first, second, finishing]);
        await vi.waitFor(() => expect(Reflect.get(database, '_bulkImportState')).toBe('finalizing'));
        gate.reject(failure);
        for (const result of await observed) {
            expect(result.status).toBe('rejected');
            if (result.status === 'rejected') { expect(result.reason).toBe(failure); }
        }
        expect(secondOperation).not.toHaveBeenCalled();
        expect(endContent).not.toHaveBeenCalled();
        expect(rollback).toHaveBeenCalledOnce();
        expectIdle(database);
        Reflect.get(database, '_beginBulkImportLifecycle').call(database);
        const next = vi.fn(async () => {});
        await runOwner(next);
        expect(next).toHaveBeenCalledOnce();
    });

    test('abort drains a failed owner chain before rollback and clears its controller', async () => {
        const {database, runOwner, rollback} = createDatabase();
        const gate = deferred();
        const failure = new Error('abort owner failed');
        const secondOperation = vi.fn(async () => {});
        const first = runOwner(async () => { await gate.promise; });
        const second = runOwner(secondOperation);
        const aborting = database.abortBulkImport();
        const observed = Promise.allSettled([first, second]);
        await vi.waitFor(() => expect(Reflect.get(database, '_bulkImportState')).toBe('finalizing'));
        expect(rollback).not.toHaveBeenCalled();
        gate.reject(failure);
        for (const result of await observed) {
            expect(result.status).toBe('rejected');
            if (result.status === 'rejected') { expect(result.reason).toBe(failure); }
        }
        await aborting;
        expect(secondOperation).not.toHaveBeenCalled();
        expect(rollback).toHaveBeenCalledOnce();
        expectIdle(database);
    });

    test('disabled flags cannot admit a new owner during delayed rollback after the tail is empty', async () => {
        const {database, runOwner, rollback} = createDatabase();
        const active = deferred();
        const rollingBack = deferred();
        rollback.mockImplementationOnce(async () => {
            await rollingBack.promise;
            return true;
        });
        const first = runOwner(async () => { await active.promise; });
        const aborting = database.abortBulkImport();
        await vi.waitFor(() => expect(Reflect.get(database, '_bulkImportState')).toBe('finalizing'));
        active.resolve();
        await first;
        await vi.waitFor(() => expect(rollback).toHaveBeenCalledOnce());
        database.setImportOptimizationFlags({experimentalGroupLocalContentDedup: false});
        expect(Reflect.get(database, '_groupLocalContentDedupTail')).toBeNull();
        expect(Reflect.get(database, '_groupLocalContentDedupPolicy')).toBeNull();
        const later = vi.fn(async () => {});
        try {
            await expect(runOwner(later)).rejects.toThrow('finalization');
            expect(later).not.toHaveBeenCalled();
        } finally {
            rollingBack.resolve();
            await aborting;
        }
        expectIdle(database);
        Reflect.get(database, '_beginBulkImportLifecycle').call(database);
        await runOwner(later);
        expect(later).toHaveBeenCalledOnce();
    });

    test('failed rollback still releases finalization ownership', async () => {
        const {database, rollback} = createDatabase();
        rollback.mockResolvedValueOnce(false);
        await expect(database.abortBulkImport()).rejects.toThrow('roll back');
        expectIdle(database);
    });

    test('abort joins pending early store session ends before rollbackImportSession runs', async () => {
        const database = new DictionaryDatabase();
        Reflect.set(database, '_db', {exec: vi.fn(), close: vi.fn()});
        Reflect.get(database, '_beginBulkImportLifecycle').call(database);
        Reflect.set(database, '_bulkImportJournalRecord', {
            version: 1,
            sessionId: 'early-end-abort-session',
            contentCheckpoint: {segments: []},
            recordCheckpoint: {shards: []},
            createdAt: 0,
        });
        Reflect.set(database, '_rollbackBulkImportSqlite', () => true);
        Reflect.set(database, '_rollbackGenerationMedia', vi.fn(async () => {}));
        Reflect.set(database, '_importJournal', {clear: vi.fn(async () => {})});
        Reflect.set(database, '_restoreRuntimeAfterBulkImportFailure', () => {});
        Reflect.set(database, '_quarantineBulkImportConnection', () => {});
        const earlyContentGate = deferred();
        const earlyRecordGate = deferred();
        /** @type {string[]} */
        const events = [];
        const content = Reflect.get(database, '_termContentStore');
        const records = Reflect.get(database, '_termRecordStore');
        Reflect.set(content, 'endImportSession', vi.fn(async () => {
            await earlyContentGate.promise;
            events.push('early-content-end-done');
        }));
        Reflect.set(records, 'endImportSession', vi.fn(async () => {
            await earlyRecordGate.promise;
            events.push('early-record-end-done');
        }));
        Reflect.set(content, 'rollbackImportSession', vi.fn(async () => {
            events.push('content-rollback');
        }));
        Reflect.set(records, 'rollbackImportSession', vi.fn(async () => {
            events.push('record-rollback');
        }));

        database.beginEarlyTermContentImportSessionEnd();
        database.beginEarlyTermRecordImportSessionEnd();
        const aborting = database.abortBulkImport();
        await Promise.resolve();
        await Promise.resolve();
        expect(events).toEqual([]);
        earlyContentGate.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(events).toEqual(['early-content-end-done']);
        earlyRecordGate.resolve();
        await aborting;
        expect(events.slice(0, 2)).toEqual(['early-content-end-done', 'early-record-end-done']);
        expect(events).toContain('content-rollback');
        expect(events).toContain('record-rollback');
        expect(Reflect.get(database, '_earlyTermContentEndPromise')).toBeNull();
        expect(Reflect.get(database, '_earlyTermRecordEndPromise')).toBeNull();
        expectIdle(database);
    });

    test('close rejects new owners and joins the current owner before releasing storage', async () => {
        const {database, runOwner, endSessions} = createDatabase();
        const gate = deferred();
        const first = runOwner(async () => { await gate.promise; });
        const closing = database.close();
        await vi.waitFor(() => expect(Reflect.get(database, '_bulkImportState')).toBe('finalizing'));
        try {
            await expect(runOwner(async () => {})).rejects.toThrow('finalization');
            expect(endSessions).not.toHaveBeenCalled();
        } finally {
            gate.resolve();
            await Promise.all([first, closing]);
        }
        expect(endSessions).toHaveBeenCalledOnce();
        expect(Reflect.get(database, '_db')).toBeNull();
        expectIdle(database);
    });

    test('purge-marker failure reopens admission without losing the existing owner', async () => {
        const {database, runOwner} = createDatabase();
        const failure = new Error('purge marker failed');
        Reflect.set(database, '_getDictionaryPurgeRoot', async () => ({
            getFileHandle: async () => { throw failure; },
        }));
        const gate = deferred();
        const first = runOwner(async () => { await gate.promise; });
        await expect(database.purge()).rejects.toBe(failure);
        expect(Reflect.get(database, '_bulkImportState')).toBe('active');
        expect(Reflect.get(database, '_groupLocalContentDedupClosing')).toBe(false);
        const next = vi.fn(async () => {});
        const second = runOwner(next);
        expect(next).not.toHaveBeenCalled();
        gate.resolve();
        await Promise.all([first, second]);
        expect(next).toHaveBeenCalledOnce();
    });
});
