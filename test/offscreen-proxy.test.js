/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {afterEach, describe, expect, test, vi} from 'vitest';

vi.mock('../ext/js/core/diagnostics-reporter.js', () => ({reportDiagnostics: vi.fn()}));

const {DictionaryDatabaseProxy, DictionaryRuntimeWorkerProxy, TranslatorProxy} = await import('../ext/js/background/offscreen-proxy.js');

describe('DictionaryRuntimeWorkerProxy', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    test('uses shared recovery and lookup retry behavior', async () => {
        class FakeWorker {
            /** @type {FakeWorker[]} */
            static instances = [];

            constructor() {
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
                this.listeners.set(type, listener);
            }
        }
        vi.stubGlobal('Worker', FakeWorker);
        const proxy = new DictionaryRuntimeWorkerProxy('/dictionary-worker.js');
        const promise = proxy.sendMessagePromise(/** @type {import('offscreen').ApiMessageAny} */ ({action: 'findTermsOffscreen'}));
        FakeWorker.instances[0].listeners.get('error')?.({message: 'crashed'});

        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
        expect(FakeWorker.instances[1].postMessage).toHaveBeenCalledWith(
            {id: 2, action: 'findTermsOffscreen', params: {}},
            [],
        );
        FakeWorker.instances[1].listeners.get('message')?.({data: {id: 2, result: {ok: true}}});
        await expect(promise).resolves.toEqual({ok: true});
    });

    test('forwards transferred import ports as one-way requests', async () => {
        class FakeWorker {
            constructor() {
                this.postMessage = vi.fn();
            }

            addEventListener() {}
        }
        vi.stubGlobal('Worker', FakeWorker);
        const proxy = new DictionaryRuntimeWorkerProxy('/dictionary-worker.js');
        const port = /** @type {MessagePort} */ (/** @type {unknown} */ ({name: 'response-port'}));
        const operationId = `${Date.now()}:test`;

        await proxy.sendMessageViaPort(
            {action: 'importDictionaryOffscreen', params: {operationId, archiveContent: new Blob([]), details: {}}},
            [port],
        );

        const client = Reflect.get(proxy, '_client');
        const worker = Reflect.get(client, '_worker');
        expect(worker.postMessage).toHaveBeenCalledWith(
            {id: 1, action: 'importDictionaryOffscreen', params: {operationId, archiveContent: expect.any(Blob), details: {}}},
            [port],
        );
    });
});

describe('DictionaryDatabaseProxy', () => {
    test('adopts an already prepared import connection without a worker round trip', async () => {
        const sendMessagePromise = vi.fn();
        const messenger = /** @type {ConstructorParameters<typeof DictionaryDatabaseProxy>[0]} */ (/** @type {unknown} */ ({sendMessagePromise}));
        const proxy = new DictionaryDatabaseProxy(messenger);
        Reflect.set(proxy, '_isPrepared', true);

        await proxy.adoptCurrentConnectionAfterImport();

        expect(sendMessagePromise).not.toHaveBeenCalled();
        expect(proxy.isPrepared()).toBe(true);
    });

    test('adopts a successful import when cached runtime state was unknown', async () => {
        const sendMessagePromise = vi.fn();
        const messenger = /** @type {ConstructorParameters<typeof DictionaryDatabaseProxy>[0]} */ (/** @type {unknown} */ ({sendMessagePromise}));
        const proxy = new DictionaryDatabaseProxy(messenger);

        await proxy.adoptCurrentConnectionAfterImport();

        expect(sendMessagePromise).not.toHaveBeenCalled();
        expect(proxy.isPrepared()).toBe(true);
    });
});

describe('TranslatorProxy', () => {
    test('sends native lookup settings through the structured-clone transport', async () => {
        const sendMessageViaPort = vi.fn(/** @type {(message: import('offscreen').McApiMessageAny, transfers: Transferable[]) => Promise<unknown>} */ (async () => ({dictionaryEntries: [], originalTextLength: 0})));
        const messenger = /** @type {ConstructorParameters<typeof TranslatorProxy>[0]} */ (/** @type {unknown} */ ({sendMessageViaPort}));
        const proxy = new TranslatorProxy(messenger);
        const enabledDictionaryMap = new Map([['JMdict', {
            index: 0,
            alias: 'JMdict',
            allowSecondarySearches: false,
            partsOfSpeechFilter: true,
            useDeinflections: true,
        }]]);
        const excludeDictionaryDefinitions = new Set(['Excluded']);
        const textReplacements = [[{pattern: /a\/b\\c/giu, replacement: 'x'}]];
        const options = /** @type {import('translation').FindTermsOptions} */ ({
            enabledDictionaryMap,
            excludeDictionaryDefinitions,
            textReplacements,
        });

        await proxy.findTerms('group', 'first', options);
        await proxy.findTerms('group', 'second', options);
        await proxy.findTerms('group', 'limited', options, 32);

        expect(sendMessageViaPort).toHaveBeenCalledTimes(3);
        expect(sendMessageViaPort.mock.calls[0][0]).toEqual({
            action: 'findTermsStructuredOffscreen',
            params: {mode: 'group', text: 'first', options},
        });
        const firstCall = /** @type {[{params: {options: import('translation').FindTermsOptions}}, Transferable[]]} */ (sendMessageViaPort.mock.calls[0]);
        expect(firstCall[1]).toEqual([]);
        expect(firstCall[0].params.options.enabledDictionaryMap).toBe(enabledDictionaryMap);
        expect(firstCall[0].params.options.excludeDictionaryDefinitions).toBe(excludeDictionaryDefinitions);
        const firstReplacementGroup = firstCall[0].params.options.textReplacements[0];
        expect(firstReplacementGroup).toHaveLength(1);
        expect(firstReplacementGroup?.[0]?.pattern).toBeInstanceOf(RegExp);
        expect(sendMessageViaPort.mock.calls[2]?.[0]).toEqual({
            action: 'findTermsStructuredOffscreen',
            params: {mode: 'group', text: 'limited', options, responseLimit: 32},
        });
    });

    test('skips redundant cache clears while handling preexisting sessions and RPC failures', async () => {
        const sendMessageViaPort = vi.fn(/** @type {(message: import('offscreen').McApiMessageAny, transfers: Transferable[]) => Promise<unknown>} */ (async () => ({dictionaryEntries: [], originalTextLength: 0})));
        const sendMessagePromise = vi.fn(async () => void 0);
        const options = /** @type {import('translation').FindTermsOptions} */ (/** @type {unknown} */ ({
            enabledDictionaryMap: new Map(),
            excludeDictionaryDefinitions: new Set(),
            textReplacements: [],
        }));

        const freshProxy = new TranslatorProxy({
            sendMessagePromise,
            sendMessageViaPort,
            isFreshRuntimeSession: () => true,
        });
        await freshProxy.clearDatabaseCaches();
        expect(sendMessagePromise).not.toHaveBeenCalled();

        await freshProxy.findTerms('group', '遠', options);
        await freshProxy.clearDatabaseCaches();
        expect(sendMessagePromise).toHaveBeenCalledTimes(1);
        expect(sendMessagePromise).toHaveBeenLastCalledWith({action: 'clearDatabaseCachesOffscreen'});

        await freshProxy.clearDatabaseCaches();
        expect(sendMessagePromise).toHaveBeenCalledTimes(1);

        sendMessagePromise.mockRejectedValueOnce(new Error('transport failed'));
        await freshProxy.findTerms('group', '近', options);
        await expect(freshProxy.clearDatabaseCaches()).rejects.toThrow('transport failed');
        await freshProxy.clearDatabaseCaches();
        expect(sendMessagePromise).toHaveBeenCalledTimes(3);

        const reusedSend = vi.fn(async () => void 0);
        const reusedProxy = new TranslatorProxy({
            sendMessagePromise: reusedSend,
            sendMessageViaPort,
            isFreshRuntimeSession: () => false,
        });
        await reusedProxy.clearDatabaseCaches();
        expect(reusedSend).toHaveBeenCalledTimes(1);
        await reusedProxy.clearDatabaseCaches();
        expect(reusedSend).toHaveBeenCalledTimes(1);
    });
});
