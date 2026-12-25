/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
import {termContentOptimizationNotificationId} from '../ext/js/background/term-content-optimization-control.js';

const reportDiagnostics = vi.fn();
vi.mock('../ext/js/core/diagnostics-reporter.js', () => ({reportDiagnostics}));

const {DictionaryWorkerClient} = await import('../ext/js/background/dictionary-worker-client.js');
const {
    dictionaryRuntimeActionNames,
    dictionaryRuntimeActionPolicies,
    getDictionaryRuntimeActionPolicy,
    hasDictionaryRuntimeActionPolicy,
} = await import('../ext/js/background/dictionary-runtime-action-policy.js');

class FakeWorker {
    /** @type {FakeWorker[]} */
    static instances = [];
    /** @type {number} */
    static constructorFailuresRemaining = 0;

    constructor() {
        if (FakeWorker.constructorFailuresRemaining > 0) {
            --FakeWorker.constructorFailuresRemaining;
            throw new Error('Worker construction failed');
        }
        /** @type {Map<string, Function[]>} */
        this.listeners = new Map();
        this.postMessage = vi.fn();
        this.terminate = vi.fn();
        FakeWorker.instances.push(this);
    }

    /**
     * @param {string} type
     * @param {Function} listener
     */
    addEventListener(type, listener) {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
    }

    /**
     * @param {string} type
     * @param {Record<string, unknown>} event
     */
    emit(type, event) {
        for (const listener of this.listeners.get(type) ?? []) {
            listener({...event, currentTarget: this});
        }
    }
}

describe('dictionary runtime action policies', () => {
    test('cover the complete worker action surface', () => {
        expect([...dictionaryRuntimeActionNames].sort()).toEqual([
            'cancelDictionaryImportOffscreen',
            'clearDatabaseCachesOffscreen',
            'connectDirectLookupPort',
            'connectToDatabaseWorker',
            'databaseGetMediaOffscreen',
            'databasePrepareOffscreen',
            'databasePurgeOffscreen',
            'databaseRefreshOffscreen',
            'databaseSetSuspendedOffscreen',
            'debugDictionaryLookupStateOffscreen',
            'debugDictionaryStorageStateOffscreen',
            'deleteDictionaryOffscreen',
            'findKanjiOffscreen',
            'findTermsBulkOffscreen',
            'findTermsOffscreen',
            'findTermsStructuredOffscreen',
            'getDatabaseRuntimeStateOffscreen',
            'getDictionaryCountsOffscreen',
            'getDictionaryInfoOffscreen',
            'getDictionaryMaintenanceStatusOffscreen',
            'getDictionaryTermProbeOffscreen',
            'getTermFrequenciesOffscreen',
            'importDictionaryOffscreen',
            'replaceDictionaryTitleOffscreen',
            'warmTermLookupCachesOffscreen',
        ].sort());
        for (const action of dictionaryRuntimeActionNames) {
            expect(hasDictionaryRuntimeActionPolicy(action)).toBe(true);
            expect(dictionaryRuntimeActionPolicies[action]).toMatchObject({
                concurrency: expect.any(String),
                timeoutClass: expect.any(String),
                retryable: expect.any(Boolean),
                requiresDatabase: expect.any(Boolean),
            });
            const policy = getDictionaryRuntimeActionPolicy(action);
            if (policy.concurrency === 'exclusive') {
                expect(policy.rejectDuringImport).toBe(true);
            }
        }
    });

    test('limits automatic retry to interactive reads while allowing cooperative warming', () => {
        const retryableActions = dictionaryRuntimeActionNames.filter((action) => getDictionaryRuntimeActionPolicy(action).retryable);
        const lookupActions = dictionaryRuntimeActionNames.filter((action) => getDictionaryRuntimeActionPolicy(action).concurrency === 'lookup');
        expect(retryableActions.sort()).toEqual([
            'findKanjiOffscreen',
            'findTermsOffscreen',
            'findTermsStructuredOffscreen',
            'getTermFrequenciesOffscreen',
        ].sort());
        expect(lookupActions.sort()).toEqual([
            ...retryableActions,
            'clearDatabaseCachesOffscreen',
            'databaseGetMediaOffscreen',
            'getDictionaryInfoOffscreen',
            'warmTermLookupCachesOffscreen',
        ].sort());
    });
});

describe('DictionaryWorkerClient', () => {
    beforeEach(() => {
        FakeWorker.instances = [];
        FakeWorker.constructorFailuresRemaining = 0;
        vi.stubGlobal('Worker', FakeWorker);
        reportDiagnostics.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    test('optional optimizer notifications have no deadline and cannot reset or recover the worker', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const worker = FakeWorker.instances[0];
        const snapshot = {sessionId: 'test', revision: 1, ownerIds: ['import'], ready: true};
        worker.postMessage.mockImplementationOnce(() => { throw new Error('optional send failed'); });
        client.notifyTermContentOptimizationState(snapshot);
        client.notifyTermContentOptimizationState({...snapshot, revision: 2, ownerIds: []});
        expect(worker.postMessage).toHaveBeenLastCalledWith({
            id: termContentOptimizationNotificationId,
            optimizationState: {...snapshot, revision: 2, ownerIds: []},
        });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(worker.terminate).not.toHaveBeenCalled();

        const lookup = client.invoke('findTermsOffscreen', {text: '日本'});
        expect(worker.postMessage).toHaveBeenLastCalledWith({id: 1, action: 'findTermsOffscreen', params: {text: '日本'}}, []);
        worker.emit('message', {data: {id: 1, result: 'found'}});
        await expect(lookup).resolves.toBe('found');

        worker.emit('error', {message: 'worker became unavailable'});
        client.notifyTermContentOptimizationState({...snapshot, revision: 3});
        expect(FakeWorker.instances).toHaveLength(1);
        expect(worker.postMessage).toHaveBeenCalledTimes(3);
    });

    test('a timed-out maintenance status probe never terminates or restarts the worker', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const worker = FakeWorker.instances[0];
        const status = expect(client.invoke('getDictionaryMaintenanceStatusOffscreen')).rejects.toThrow('Timed out');
        await vi.advanceTimersByTimeAsync(30_000);
        await status;
        expect(worker.terminate).not.toHaveBeenCalled();
        worker.emit('message', {data: {id: 1, result: {workerPending: false}}});
        expect(worker.terminate).not.toHaveBeenCalled();

        worker.emit('error', {message: 'worker became unavailable'});
        await expect(client.invoke('getDictionaryMaintenanceStatusOffscreen')).rejects.toThrow('worker became unavailable');
        expect(FakeWorker.instances).toHaveLength(1);
    });

    test('restarts and retries an interactive lookup after an early worker failure', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js', {context: 'Test worker'});
        const promise = client.invoke('findTermsOffscreen', {text: '日本'});
        const firstWorker = FakeWorker.instances[0];
        firstWorker.emit('error', {message: 'crashed'});
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
        const secondWorker = FakeWorker.instances[1];
        expect(firstWorker.terminate).toHaveBeenCalledOnce();
        expect(secondWorker).toBeDefined();
        expect(secondWorker.postMessage).toHaveBeenCalledWith(
            {id: 2, action: 'findTermsOffscreen', params: {text: '日本'}},
            [],
        );

        secondWorker.emit('message', {data: {id: 2, result: {ok: true}}});
        await expect(promise).resolves.toEqual({ok: true});
        expect(reportDiagnostics).toHaveBeenCalledWith('dictionary-worker-request-retry', expect.objectContaining({
            action: 'findTermsOffscreen',
            attempt: 2,
        }));
    });

    test('keeps an interactive retry within the original timeout deadline', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const promise = client.invoke('findKanjiOffscreen', {text: '日'});
        const expectation = expect(promise).rejects.toThrow(/findKanjiOffscreen.*20000ms/);

        await vi.advanceTimersByTimeAsync(10_000);
        FakeWorker.instances[0].emit('error', {message: 'crashed'});
        await vi.advanceTimersByTimeAsync(19_999);
        expect(FakeWorker.instances).toHaveLength(2);
        expect(FakeWorker.instances[1].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expectation;
        expect(FakeWorker.instances).toHaveLength(2);
        expect(FakeWorker.instances[0].terminate).toHaveBeenCalledOnce();
        expect(FakeWorker.instances[1].terminate).toHaveBeenCalledOnce();
    });

    test('never retries a timed-out mutation', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const promise = client.invoke('deleteDictionaryOffscreen', {dictionaryTitle: 'Test'});
        const expectation = expect(promise).rejects.toThrow(/deleteDictionaryOffscreen.*300000ms/);

        await vi.advanceTimersByTimeAsync(300_000);
        await expectation;
        expect(FakeWorker.instances).toHaveLength(1);
        expect(FakeWorker.instances[0].terminate).toHaveBeenCalledOnce();

        const recovered = client.invoke('findTermsOffscreen', {text: '日本'});
        const recoveredResult = expect(recovered).resolves.toEqual({ok: true});
        expect(FakeWorker.instances).toHaveLength(2);
        expect(FakeWorker.instances[1].postMessage).toHaveBeenCalledWith(
            {id: 2, action: 'findTermsOffscreen', params: {text: '日本'}},
            [],
        );
        FakeWorker.instances[1].emit('message', {data: {id: 2, result: {ok: true}}});
        await recoveredResult;
        expect(FakeWorker.instances[1].postMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({action: 'deleteDictionaryOffscreen'}),
            expect.anything(),
        );
    });

    test.each(['findTermsOffscreen', 'getDictionaryCountsOffscreen'])(
        'a timed-out %s does not terminate a longer-lived mutation owner',
        async (action) => {
            vi.useFakeTimers();
            const client = new DictionaryWorkerClient('/dictionary-worker.js');
            const worker = FakeWorker.instances[0];
            const mutation = client.invoke('deleteDictionaryOffscreen', {dictionaryTitle: 'Test'});
            const mutationResult = expect(mutation).resolves.toEqual({deleted: true});
            const request = client.invoke(action, {dictionaryTitle: 'Test'});
            const requestError = expect(request).rejects.toThrow(new RegExp(`${action}.*30000ms`));

            await vi.advanceTimersByTimeAsync(30_000);
            await requestError;
            expect(worker.terminate).not.toHaveBeenCalled();
            expect(Reflect.get(client, '_responseHandlers').size).toBe(1);

            worker.emit('message', {data: {id: 2, result: {tooLate: true}}});
            expect(worker.terminate).not.toHaveBeenCalled();
            expect(reportDiagnostics).not.toHaveBeenCalledWith('dictionary-worker-unmatched-response', expect.anything());
            worker.emit('message', {data: {id: 1, result: {deleted: true}}});
            await mutationResult;
            expect(worker.terminate).not.toHaveBeenCalled();
        },
    );

    test('protects a worker only for the actual remaining longer mutation deadline', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const worker = FakeWorker.instances[0];
        const mutation = client.invoke('deleteDictionaryOffscreen', {});
        const mutationError = expect(mutation).rejects.toThrow(/deleteDictionaryOffscreen.*300000ms/);
        await vi.advanceTimersByTimeAsync(269_999);
        const read = client.invoke('getDictionaryCountsOffscreen', {});
        const readError = expect(read).rejects.toThrow(/getDictionaryCountsOffscreen.*30000ms/);

        await vi.advanceTimersByTimeAsync(30_000);
        await readError;
        expect(worker.terminate).not.toHaveBeenCalled();
        expect(Reflect.get(client, '_responseHandlers').size).toBe(1);
        worker.emit('message', {data: {id: 2, result: {tooLate: true}}});
        await vi.advanceTimersByTimeAsync(1);
        await mutationError;
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(Reflect.get(client, '_responseHandlers').size).toBe(0);
    });

    test('a staggered read swarm cannot keep an unresponsive worker alive indefinitely', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const firstWorker = FakeWorker.instances[0];
        const first = client.invoke('getDictionaryCountsOffscreen', {});
        const firstError = expect(first).rejects.toThrow(/getDictionaryCountsOffscreen.*30000ms/);
        await vi.advanceTimersByTimeAsync(10_000);
        const second = client.invoke('getDictionaryInfoOffscreen', {});
        const secondError = expect(second).rejects.toThrow(/Timed out waiting for Dictionary worker response/);
        await vi.advanceTimersByTimeAsync(10_000);
        const third = client.invoke('getDictionaryTermProbeOffscreen', {});
        const thirdError = expect(third).rejects.toThrow(/Timed out waiting for Dictionary worker response/);

        await vi.advanceTimersByTimeAsync(10_000);
        await Promise.all([firstError, secondError, thirdError]);
        expect(firstWorker.terminate).toHaveBeenCalledOnce();
        expect(Reflect.get(client, '_responseHandlers').size).toBe(0);

        const recovered = client.invoke('getDictionaryCountsOffscreen', {});
        const recoveredResult = expect(recovered).resolves.toEqual({ok: true});
        expect(FakeWorker.instances).toHaveLength(2);
        FakeWorker.instances[1].emit('message', {data: {id: 4, result: {ok: true}}});
        await recoveredResult;
    });

    test('a lookup-only import status timeout cannot terminate an active streamed import', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const worker = FakeWorker.instances[0];
        const importPort = {};
        const importRequest = client.invoke('importDictionaryOffscreen', {operationId: 'import-A'}, [importPort]);
        const importResult = expect(importRequest).resolves.toEqual({imported: true});
        const statusRequest = client.invoke('cancelDictionaryImportOffscreen', {operationId: 'import-A', lookupOnly: true});
        const statusError = expect(statusRequest).rejects.toThrow(/cancelDictionaryImportOffscreen.*30000ms/);

        await vi.advanceTimersByTimeAsync(30_000);
        await statusError;
        expect(worker.terminate).not.toHaveBeenCalled();
        expect(Reflect.get(client, '_responseHandlers').size).toBe(1);
        worker.emit('message', {data: {id: 2, result: {lateStatus: true}}});
        expect(worker.terminate).not.toHaveBeenCalled();
        worker.emit('message', {data: {id: 1, result: {imported: true}}});
        await importResult;

        expect(worker.terminate).not.toHaveBeenCalled();
        expect(Reflect.get(client, '_responseHandlers').size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(worker.postMessage).toHaveBeenCalledTimes(2);
        expect(worker.postMessage).toHaveBeenCalledWith(
            {id: 1, action: 'importDictionaryOffscreen', params: {operationId: 'import-A'}},
            [importPort],
        );
        expect(reportDiagnostics).not.toHaveBeenCalledWith('dictionary-worker-request-retry', expect.anything());
    });

    test('an actual import-cancel timeout can terminate a hung import worker', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const worker = FakeWorker.instances[0];
        const importRequest = client.invoke('importDictionaryOffscreen', {operationId: 'import-A'}, [{}]);
        const importError = expect(importRequest).rejects.toThrow(/cancelDictionaryImportOffscreen.*30000ms/);
        const cancelRequest = client.invoke('cancelDictionaryImportOffscreen', {operationId: 'import-A'});
        const cancelError = expect(cancelRequest).rejects.toThrow(/cancelDictionaryImportOffscreen.*30000ms/);

        await vi.advanceTimersByTimeAsync(30_000);
        await Promise.all([importError, cancelError]);
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(Reflect.get(client, '_responseHandlers').size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('retired timed-out response IDs remain bounded and their late replies are ignored', () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        Reflect.set(client, '_requestId', 300);
        const retire = Reflect.get(client, '_retireResponseId');
        for (let id = 1; id <= 300; ++id) { retire.call(client, id); }
        expect(Reflect.get(client, '_retiredResponseIds').size).toBe(256);
        expect(Reflect.get(client, '_retiredResponseIdFloor')).toBe(44);

        FakeWorker.instances[0].emit('message', {data: {id: 1, result: {tooLate: true}}});
        expect(FakeWorker.instances[0].terminate).not.toHaveBeenCalled();
        expect(reportDiagnostics).toHaveBeenCalledWith('dictionary-worker-late-response', expect.objectContaining({id: 1}));
        expect(reportDiagnostics).not.toHaveBeenCalledWith('dictionary-worker-unmatched-response', expect.anything());
    });

    test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 2])('rejects malformed or unissued response ID %s before retired-ID handling', async (id) => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const request = client.invoke('findTermsOffscreen', {text: '日本'});
        const requestResult = expect(request).resolves.toEqual({ok: true});
        const worker = FakeWorker.instances[0];
        worker.emit('message', {data: {id, result: {unexpected: true}}});

        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
        expect(worker.terminate).toHaveBeenCalledOnce();
        FakeWorker.instances[1].emit('message', {data: {id: 2, result: {ok: true}}});
        await requestResult;
    });

    test('does not let malformed IDs pass after retirement overflow or worker recreation', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        Reflect.set(client, '_requestId', 300);
        const retire = Reflect.get(client, '_retireResponseId');
        for (let id = 1; id <= 300; ++id) { retire.call(client, id); }
        const firstWorker = FakeWorker.instances[0];
        const firstPending = client.invoke('findTermsOffscreen', {text: '日本'});
        const firstResult = expect(firstPending).resolves.toEqual({ok: true});
        firstWorker.emit('message', {data: {id: 0, result: {unexpected: true}}});
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
        FakeWorker.instances[1].emit('message', {data: {id: 302, result: {ok: true}}});
        await firstResult;

        const secondPending = client.invoke('findKanjiOffscreen', {text: '日'});
        const secondResult = expect(secondPending).rejects.toThrow('returned a response without a request id');
        FakeWorker.instances[1].emit('error', {message: 'recreate'});
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(3));
        const replacement = FakeWorker.instances[2];
        replacement.emit('message', {data: {id: 2, result: {oldGeneration: true}}});
        await secondResult;
        expect(replacement.terminate).toHaveBeenCalledOnce();
    });

    test('does not retry a structured application error', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const promise = client.invoke('findTermsOffscreen', {text: '日本'});
        FakeWorker.instances[0].emit('message', {
            data: {id: 1, error: {name: 'Error', message: 'Invalid lookup options', stack: ''}},
        });

        await expect(promise).rejects.toThrow('Invalid lookup options');
        expect(FakeWorker.instances).toHaveLength(1);
    });

    test('does not retry a request that cannot be serialized or terminate its healthy worker', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        FakeWorker.instances[0].postMessage.mockImplementationOnce(() => {
            throw new DOMException('Value could not be cloned', 'DataCloneError');
        });

        await expect(client.invoke('findTermsOffscreen', {text: '日本'})).rejects.toThrow('failed to send findTermsOffscreen');
        expect(FakeWorker.instances).toHaveLength(1);
        expect(FakeWorker.instances[0].terminate).not.toHaveBeenCalled();
    });

    test('invalid request serialization does not reject unrelated in-flight lookups', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const pendingLookup = client.invoke('findTermsOffscreen', {text: '日本'});
        const worker = FakeWorker.instances[0];
        worker.postMessage.mockImplementationOnce(() => {
            throw new DOMException('Uncloneable mutation argument', 'DataCloneError');
        });
        await expect(client.invoke('deleteDictionaryOffscreen', {dictionaryTitle: 'Test'}))
            .rejects.toThrow('failed to send deleteDictionaryOffscreen');

        expect(worker.terminate).not.toHaveBeenCalled();
        expect(FakeWorker.instances).toHaveLength(1);
        worker.emit('message', {data: {id: 1, result: {dictionaryEntries: [1]}}});
        await expect(pendingLookup).resolves.toEqual({dictionaryEntries: [1]});

        const nextLookup = client.invoke('findKanjiOffscreen', {text: '日'});
        worker.emit('message', {data: {id: 2, result: {dictionaryEntries: [2]}}});
        await expect(nextLookup).resolves.toEqual({dictionaryEntries: [2]});
        expect(FakeWorker.instances).toHaveLength(1);
    });

    test('one-way import send serialization failure does not terminate unrelated worker requests', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const pendingLookup = client.invoke('findTermsOffscreen', {text: '猫'});
        const worker = FakeWorker.instances[0];
        worker.postMessage.mockImplementationOnce(() => {
            throw new DOMException('Detached transfer port', 'DataCloneError');
        });

        expect(() => client.post('importDictionaryOffscreen', {operationId: 'bad'}, []))
            .toThrow('failed to send importDictionaryOffscreen');
        expect(worker.terminate).not.toHaveBeenCalled();
        worker.emit('message', {data: {id: 1, result: {ok: true}}});
        await expect(pendingLookup).resolves.toEqual({ok: true});
    });

    test('does not replay a mutation rejected by a shared worker failure', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const lookupPromise = client.invoke('findTermsOffscreen', {text: '日本'});
        const mutationPromise = client.invoke('deleteDictionaryOffscreen', {dictionaryTitle: 'Test'});
        const mutationExpectation = expect(mutationPromise).rejects.toThrow('crashed');

        FakeWorker.instances[0].emit('error', {message: 'crashed'});
        await mutationExpectation;
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
        FakeWorker.instances[1].emit('message', {data: {id: 3, result: {ok: true}}});
        await expect(lookupPromise).resolves.toEqual({ok: true});
        expect(FakeWorker.instances[1].postMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({action: 'deleteDictionaryOffscreen'}),
            expect.anything(),
        );
    });

    test.each(['message', 'messageerror', 'error'])('cleans up initial worker setup when %s registration throws', (failedType) => {
        const originalAdd = FakeWorker.prototype.addEventListener;
        vi.spyOn(FakeWorker.prototype, 'addEventListener').mockImplementation((type, listener) => {
            if (type === failedType) { throw new Error('Listener registration failed'); }
            originalAdd.call(FakeWorker.instances[0], type, listener);
        });
        expect(() => new DictionaryWorkerClient('/dictionary-worker.js')).toThrow('Listener registration failed');
        expect(FakeWorker.instances[0].terminate).toHaveBeenCalledOnce();
    });

    test('failed listener setup during restart does not publish a poisoned replacement', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const failedLookup = client.invoke('findTermsOffscreen', {text: '日本'});
        const originalAdd = FakeWorker.prototype.addEventListener;
        const add = vi.spyOn(FakeWorker.prototype, 'addEventListener').mockImplementation((type, listener) => {
            if (type === 'messageerror') { throw new Error('Listener registration failed'); }
            originalAdd.call(FakeWorker.instances[1], type, listener);
        });
        FakeWorker.instances[0].emit('error', {message: 'crashed'});
        await expect(failedLookup).rejects.toThrow('could not be restarted');
        expect(FakeWorker.instances[1].terminate).toHaveBeenCalledOnce();
        expect(Reflect.get(client, '_worker')).toBe(FakeWorker.instances[0]);
        expect(Reflect.get(client, '_fatalError')).not.toBeNull();
        add.mockRestore();
        const recovered = client.invoke('findTermsOffscreen', {text: '日本'});
        const observed = recovered.catch(() => null);
        expect(FakeWorker.instances).toHaveLength(3);
        FakeWorker.instances[2].emit('message', {data: {id: 2, result: {ok: true}}});
        await expect(recovered).resolves.toEqual({ok: true});
        await observed;
    });

    test('can recover on a later request after worker recreation throws', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const failedLookup = client.invoke('findTermsOffscreen', {text: '日本'});
        FakeWorker.constructorFailuresRemaining = 1;
        FakeWorker.instances[0].emit('error', {message: 'crashed'});
        await expect(failedLookup).rejects.toThrow('could not be restarted');

        const recoveredLookup = client.invoke('findTermsOffscreen', {text: '日本'});
        expect(FakeWorker.instances).toHaveLength(2);
        FakeWorker.instances[1].emit('message', {data: {id: 2, result: {ok: true}}});
        await expect(recoveredLookup).resolves.toEqual({ok: true});
    });

    test('ignores a late response from a terminated worker generation', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const promise = client.invoke('findTermsOffscreen', {text: '日本'});
        const firstWorker = FakeWorker.instances[0];
        firstWorker.emit('error', {message: 'crashed'});
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));

        firstWorker.emit('message', {data: {id: 1, result: {stale: true}}});
        expect(reportDiagnostics).not.toHaveBeenCalledWith('dictionary-worker-unmatched-response', expect.anything());
        FakeWorker.instances[1].emit('message', {data: {id: 2, result: {ok: true}}});
        await expect(promise).resolves.toEqual({ok: true});
    });

    test('restarts after a malformed response instead of waiting for timeout', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const promise = client.invoke('findTermsOffscreen', {text: '日本'});
        FakeWorker.instances[0].emit('message', {data: {result: {invalid: true}}});

        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
        expect(FakeWorker.instances[0].terminate).toHaveBeenCalledOnce();
        FakeWorker.instances[1].emit('message', {data: {id: 2, result: {ok: true}}});
        await expect(promise).resolves.toEqual({ok: true});
    });

    test('restarts after an invalid serialized error response', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const promise = client.invoke('findTermsOffscreen', {text: '日本'});
        FakeWorker.instances[0].emit('message', {data: {id: 1, error: null}});

        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
        FakeWorker.instances[1].emit('message', {data: {id: 2, result: {ok: true}}});
        await expect(promise).resolves.toEqual({ok: true});
    });

    test('isolates failures in the fatal-error observer', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js', {
            onFatalError: () => { throw new Error('Observer failed'); },
        });
        const promise = client.invoke('deleteDictionaryOffscreen', {dictionaryTitle: 'Test'});
        FakeWorker.instances[0].emit('error', {message: 'crashed'});

        await expect(promise).rejects.toThrow('crashed');
        expect(reportDiagnostics).toHaveBeenCalledWith('dictionary-worker-fatal-callback-failed', expect.objectContaining({
            message: 'Observer failed',
        }));
    });

    test('consumes one-way acknowledgements without unmatched-response diagnostics', () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        client.post('importDictionaryOffscreen', {archiveContent: null}, []);
        FakeWorker.instances[0].emit('message', {data: {id: 1, result: undefined}});

        expect(reportDiagnostics).not.toHaveBeenCalledWith('dictionary-worker-unmatched-response', expect.anything());
    });

    test('does not terminate worker on 30s timeout while a one-way streamed import is active', async () => {
        vi.useFakeTimers();
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        const worker = FakeWorker.instances[0];
        client.post('importDictionaryOffscreen', {archiveContent: null}, []);
        const lookupPromise = client.invoke('cancelDictionaryImportOffscreen', {operationId: '1', lookupOnly: true});
        const rejection = expect(lookupPromise).rejects.toThrow('Timed out waiting for Dictionary worker response to cancelDictionaryImportOffscreen');

        await vi.advanceTimersByTimeAsync(30_000);
        await rejection;
        expect(worker.terminate).not.toHaveBeenCalled();
        expect(FakeWorker.instances).toHaveLength(1);
    });

    test('connectDirectLookupPort restarts a crashed worker while maintenance status observation does not', async () => {
        const client = new DictionaryWorkerClient('/dictionary-worker.js');
        FakeWorker.instances[0].emit('error', {message: 'crashed'});

        await expect(client.invoke('getDictionaryMaintenanceStatusOffscreen', {})).rejects.toThrow('crashed');
        expect(FakeWorker.instances).toHaveLength(1);

        const connectPromise = client.invoke('connectDirectLookupPort', {});
        expect(FakeWorker.instances).toHaveLength(2);
        FakeWorker.instances[1].emit('message', {data: {id: 1, result: undefined}});
        await expect(connectPromise).resolves.toBeUndefined();
    });

    test('does not retry an interactive lookup or spawn a replacement worker after timeout with sub-ms remainder', async () => {
        vi.useFakeTimers();
        let now = 100;
        const perfSpy = vi.spyOn(globalThis.performance, 'now').mockImplementation(() => now);
        try {
            const client = new DictionaryWorkerClient('/dictionary-worker.js');
            const promise = client.invoke('findTermsOffscreen', {text: '日本'});
            const rejection = expect(promise).rejects.toThrow(/Timed out waiting for Dictionary worker response to findTermsOffscreen/);
            // Simulate HTML setTimeout flooring firing 0.5ms before deadline.
            now = 30_099.5;
            await vi.advanceTimersByTimeAsync(30_000);
            await rejection;
            expect(FakeWorker.instances).toHaveLength(1);
            expect(FakeWorker.instances[0].terminate).toHaveBeenCalledOnce();
        } finally {
            perfSpy.mockRestore();
        }
    });
});
