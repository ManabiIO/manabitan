/*
 * Copyright (C) 2026  Yomitan Authors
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

import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

const {DictionaryRuntimeWorkerProxy, OffscreenProxy} = await import('../ext/js/background/offscreen-proxy.js');

/**
 * @param {(message: Record<string, unknown>, transfers: Transferable[]) => void} [onPostMessage]
 * @returns {MessagePort & {close: ReturnType<typeof vi.fn>, postMessage: ReturnType<typeof vi.fn>}}
 */
function createPort(onPostMessage = () => {}) {
    return /** @type {MessagePort & {close: ReturnType<typeof vi.fn>, postMessage: ReturnType<typeof vi.fn>}} */ (/** @type {unknown} */ ({
        close: vi.fn(),
        onmessage: null,
        onmessageerror: null,
        postMessage: vi.fn((message, transfers = []) => {
            onPostMessage(/** @type {Record<string, unknown>} */ (message), transfers);
        }),
    }));
}

/** @returns {import('translation').FindTermsOptions} */
function createPartialFindTermsOptions() {
    return /** @type {import('translation').FindTermsOptions} */ (/** @type {unknown} */ ({}));
}

/**
 * @param {MessagePort} port
 * @param {Record<string, unknown>} response
 */
function respond(port, response) {
    port.onmessage?.(/** @type {MessageEvent} */ (/** @type {unknown} */ ({currentTarget: port, data: response})));
}

describe('OffscreenProxy bridge reliability', () => {
    /** @type {typeof globalThis.chrome|undefined} */
    let originalChrome;

    beforeEach(() => {
        originalChrome = globalThis.chrome;
        globalThis.chrome = /** @type {typeof globalThis.chrome} */ (/** @type {unknown} */ ({
            runtime: {
                lastError: undefined,
                getURL: vi.fn(() => 'chrome-extension://test/offscreen.html'),
                getContexts: vi.fn().mockResolvedValue([{}]),
            },
            offscreen: {
                createDocument: vi.fn().mockResolvedValue(void 0),
            },
        }));
    });

    afterEach(() => {
        vi.useRealTimers();
        if (typeof originalChrome === 'undefined') {
            // @ts-expect-error - test restores deleted global
            delete globalThis.chrome;
        } else {
            globalThis.chrome = originalChrome;
        }
        vi.restoreAllMocks();
    });

    test('waits for an acknowledged request on an asynchronously registered control port', async () => {
        /** @type {MessagePort|null} */
        let port = null;
        port = createPort((message) => {
            queueMicrotask(() => { respond(/** @type {MessagePort} */ (port), {id: message.id, result: undefined}); });
        });
        /** @type {InstanceType<typeof OffscreenProxy>|null} */
        let proxy = null;
        const webExtension = {
            sendMessagePromise: vi.fn(async (message) => {
                if (message?.action === 'createAndRegisterPortOffscreen' && proxy !== null) {
                    queueMicrotask(() => { void proxy?.registerOffscreenPort(/** @type {MessagePort} */ (port)); });
                }
                return {result: null};
            }),
        };
        proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));

        await proxy.sendMessageViaPort({action: 'connectToDatabaseWorker'}, []);

        expect(webExtension.sendMessagePromise).toHaveBeenCalledWith({action: 'createAndRegisterPortOffscreen'});
        expect(port.postMessage).toHaveBeenCalledWith({action: 'connectToDatabaseWorker', id: 1}, []);
    });

    test('returns request results from the acknowledged control port', async () => {
        /** @type {MessagePort|null} */
        let port = null;
        const result = {dictionaryEntries: [], originalTextLength: 2};
        port = createPort((message) => {
            queueMicrotask(() => { respond(/** @type {MessagePort} */ (port), {id: message.id, result}); });
        });
        const webExtension = {sendMessagePromise: vi.fn(async () => ({result: null}))};
        const proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(port);

        await expect(proxy.sendMessageViaPort({
            action: 'findTermsStructuredOffscreen',
            params: {
                mode: 'group',
                text: '日本',
                options: createPartialFindTermsOptions(),
            },
        }, [])).resolves.toBe(result);
    });

    test('rotates a stale control port and retries a request without transferables', async () => {
        const stalePort = createPort(() => { throw new Error('stale'); });
        /** @type {MessagePort|null} */
        let freshPort = null;
        freshPort = createPort((message) => {
            queueMicrotask(() => { respond(/** @type {MessagePort} */ (freshPort), {id: message.id, result: undefined}); });
        });
        /** @type {InstanceType<typeof OffscreenProxy>|null} */
        let proxy = null;
        const webExtension = {
            sendMessagePromise: vi.fn(async (message) => {
                if (message?.action === 'createAndRegisterPortOffscreen' && proxy !== null) {
                    queueMicrotask(() => { void proxy?.registerOffscreenPort(/** @type {MessagePort} */ (freshPort)); });
                }
                return {result: null};
            }),
        };
        proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(stalePort);

        await proxy.sendMessageViaPort({action: 'connectToDatabaseWorker'}, []);

        expect(stalePort.postMessage).toHaveBeenCalledOnce();
        expect(stalePort.close).toHaveBeenCalledOnce();
        expect(freshPort.postMessage).toHaveBeenCalledWith({action: 'connectToDatabaseWorker', id: 2}, []);
    });

    test('recreates a missing offscreen document after the control port dies', async () => {
        const stalePort = createPort(() => { throw new Error('stale'); });
        /** @type {MessagePort|null} */
        let freshPort = null;
        freshPort = createPort((message) => {
            queueMicrotask(() => { respond(/** @type {MessagePort} */ (freshPort), {id: message.id, result: undefined}); });
        });
        /** @type {InstanceType<typeof OffscreenProxy>|null} */
        let proxy = null;
        const createDocument = vi.fn(async () => {
            await proxy?.registerOffscreenPort(/** @type {MessagePort} */ (freshPort));
        });
        globalThis.chrome = /** @type {typeof globalThis.chrome} */ (/** @type {unknown} */ ({
            runtime: {
                lastError: undefined,
                getURL: vi.fn(() => 'chrome-extension://test/offscreen.html'),
                getContexts: vi.fn(async () => []),
            },
            offscreen: {createDocument},
        }));
        const webExtension = {
            sendMessagePromise: vi.fn(async () => {
                throw new Error('Could not establish connection. Receiving end does not exist.');
            }),
        };
        proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(stalePort);

        await proxy.sendMessageViaPort({action: 'connectToDatabaseWorker'}, []);

        expect(stalePort.close).toHaveBeenCalledOnce();
        expect(createDocument).toHaveBeenCalledOnce();
        expect(freshPort.postMessage).toHaveBeenCalledWith({action: 'connectToDatabaseWorker', id: 2}, []);
    });

    test('rotates a silently disconnected lookup port after the acceptance deadline', async () => {
        vi.useFakeTimers();
        const stalePort = createPort();
        /** @type {MessagePort|null} */
        let freshPort = null;
        const result = {dictionaryEntries: [], originalTextLength: 2};
        freshPort = createPort((message) => {
            queueMicrotask(() => { respond(/** @type {MessagePort} */ (freshPort), {id: message.id, result}); });
        });
        /** @type {InstanceType<typeof OffscreenProxy>|null} */
        let proxy = null;
        const webExtension = {
            sendMessagePromise: vi.fn(async (message) => {
                if (message?.action === 'createAndRegisterPortOffscreen' && proxy !== null) {
                    queueMicrotask(() => { void proxy?.registerOffscreenPort(/** @type {MessagePort} */ (freshPort)); });
                }
                return {result: null};
            }),
        };
        proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(stalePort);
        const lookup = proxy.sendMessageViaPort({
            action: 'findTermsStructuredOffscreen',
            params: {mode: 'group', text: '日本', options: createPartialFindTermsOptions()},
        }, []);

        await vi.advanceTimersByTimeAsync(3_000);

        await expect(lookup).resolves.toBe(result);
        expect(stalePort.close).toHaveBeenCalledOnce();
        expect(freshPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            action: 'findTermsStructuredOffscreen',
            id: 2,
        }), []);
    });

    test('does not retry after attempting to transfer ownership', async () => {
        const stalePort = createPort(() => { throw new Error('stale'); });
        const webExtension = {sendMessagePromise: vi.fn(async () => ({result: null}))};
        const proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(stalePort);
        const transferredPort = /** @type {MessagePort} */ (/** @type {unknown} */ ({name: 'database-port'}));

        await expect(proxy.sendMessageViaPort({action: 'connectToDatabaseWorker'}, [transferredPort])).rejects.toThrow(
            'Failed to send offscreen control message',
        );
        expect(stalePort.postMessage).toHaveBeenCalledOnce();
        expect(webExtension.sendMessagePromise).not.toHaveBeenCalled();
    });

    test('propagates application errors without rotating a healthy control port', async () => {
        /** @type {MessagePort|null} */
        let port = null;
        port = createPort((message) => {
            queueMicrotask(() => {
                respond(/** @type {MessagePort} */ (port), {
                    id: message.id,
                    error: {name: 'Error', message: 'Database preparation failed', stack: ''},
                });
            });
        });
        const webExtension = {sendMessagePromise: vi.fn(async () => ({result: null}))};
        const proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(port);

        await expect(proxy.sendMessageViaPort({action: 'connectToDatabaseWorker'}, [])).rejects.toThrow('Database preparation failed');
        expect(port.close).not.toHaveBeenCalled();
        expect(Reflect.get(proxy, '_currentOffscreenPort')).toBe(port);
    });

    test('a local clone failure cannot rotate a healthy port or reject another admitted request', async () => {
        const port = createPort((message) => { structuredClone(message); });
        const webExtension = {sendMessagePromise: vi.fn(async () => ({result: null}))};
        const proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(port);
        const channel = new MessageChannel();
        const pending = proxy.sendMessageViaPort({action: 'connectToDatabaseWorker'}, [channel.port2]);
        // Observe a baseline rejection immediately without leaving its promise unhandled.
        const outcome = pending.then(() => 'acknowledged', (error) => error);
        try {
            await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledOnce());
            const options = createPartialFindTermsOptions();
            Reflect.set(options, 'uncloneable', () => {});
            await expect(proxy.sendMessageViaPort({
                action: 'findTermsStructuredOffscreen',
                params: {mode: 'group', text: '日本', options},
            }, [])).rejects.toMatchObject({name: 'DataCloneError'});
            expect(port.close).not.toHaveBeenCalled();
            expect(Reflect.get(proxy, '_currentOffscreenPort')).toBe(port);
            respond(port, {id: 1, result: undefined});
            expect(await outcome).toBe('acknowledged');
            expect(port.postMessage).toHaveBeenCalledTimes(2);
            expect(webExtension.sendMessagePromise).not.toHaveBeenCalled();
            expect(Reflect.get(proxy, '_offscreenControlResponseHandlers').size).toBe(0);
        } finally {
            Reflect.get(proxy, '_clearCurrentOffscreenPort').call(proxy, port);
            channel.port1.close();
            channel.port2.close();
        }
    });

    test('rejects pending acknowledgements when the control port is replaced', async () => {
        const firstPort = createPort();
        const secondPort = createPort();
        const webExtension = {sendMessagePromise: vi.fn(async () => ({result: null}))};
        const proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(firstPort);
        const transferredPort = /** @type {MessagePort} */ (/** @type {unknown} */ ({name: 'database-port'}));
        const pending = proxy.sendMessageViaPort({action: 'connectToDatabaseWorker'}, [transferredPort]);
        const expectation = expect(pending).rejects.toThrow('Offscreen control port disconnected');

        await vi.waitFor(() => expect(firstPort.postMessage).toHaveBeenCalledOnce());
        await proxy.registerOffscreenPort(secondPort);

        await expectation;
        expect(firstPort.close).toHaveBeenCalledOnce();
        expect(Reflect.get(proxy, '_offscreenControlResponseHandlers').size).toBe(0);
    });

    test('routes structured term lookups over direct lookup port and falls back to control port on disconnect', async () => {
        const controlPort = createPort();
        const directPort = createPort();
        const webExtension = {sendMessagePromise: vi.fn(async () => ({result: null}))};
        const proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(controlPort, directPort);

        const directResult = {dictionaryEntries: [{id: 1}], originalTextLength: 2};
        const directLookup = proxy.sendMessageViaPort({
            action: 'findTermsStructuredOffscreen',
            params: {mode: 'group', text: '日本', options: createPartialFindTermsOptions()},
        }, []);
        await vi.waitFor(() => expect(directPort.postMessage).toHaveBeenCalledOnce());
        expect(controlPort.postMessage).not.toHaveBeenCalled();
        respond(directPort, {id: 1, accepted: true});
        respond(directPort, {id: 1, result: directResult});
        await expect(directLookup).resolves.toBe(directResult);

        // If the direct lookup port errors mid-flight, the proxy clears only the
        // direct port and transparently retries on the healthy control port.
        const fallbackResult = {dictionaryEntries: [{id: 2}], originalTextLength: 2};
        const fallbackLookup = proxy.sendMessageViaPort({
            action: 'findTermsStructuredOffscreen',
            params: {mode: 'group', text: '日本', options: createPartialFindTermsOptions()},
        }, []);
        await vi.waitFor(() => expect(directPort.postMessage).toHaveBeenCalledTimes(2));
        directPort.onmessageerror?.(new MessageEvent('messageerror'));
        await vi.waitFor(() => expect(controlPort.postMessage).toHaveBeenCalledOnce());
        expect(directPort.close).toHaveBeenCalledOnce();
        expect(controlPort.close).not.toHaveBeenCalled();
        respond(controlPort, {id: 3, accepted: true});
        respond(controlPort, {id: 3, result: fallbackResult});
        await expect(fallbackLookup).resolves.toBe(fallbackResult);
        expect(Reflect.get(proxy, '_offscreenControlResponseHandlers').size).toBe(0);
    });

    test('recovers control port when both direct lookup port and control port are stale', async () => {
        const staleControlPort = createPort();
        const staleDirectPort = createPort();
        const freshControlPort = createPort();
        const webExtension = {
            sendMessagePromise: vi.fn(async () => {
                queueMicrotask(() => {
                    void proxy.registerOffscreenPort(freshControlPort);
                });
                return {result: null};
            }),
        };
        const proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        vi.spyOn(proxy, '_ensureOffscreenDocument').mockResolvedValue();
        await proxy.registerOffscreenPort(staleControlPort, staleDirectPort);

        const expected = {dictionaryEntries: [{id: 9}], originalTextLength: 2};
        const lookup = proxy.sendMessageViaPort({
            action: 'findTermsStructuredOffscreen',
            params: {mode: 'group', text: '日本', options: createPartialFindTermsOptions()},
        }, []);

        // Attempt 0 fails on dead direct lookup port.
        await vi.waitFor(() => expect(staleDirectPort.postMessage).toHaveBeenCalledOnce());
        staleDirectPort.onmessageerror?.(new MessageEvent('messageerror'));

        // Attempt 1 fails on dead control port.
        await vi.waitFor(() => expect(staleControlPort.postMessage).toHaveBeenCalledOnce());
        staleControlPort.onmessageerror?.(new MessageEvent('messageerror'));

        // Attempt 2 recovers a fresh control port and completes.
        await vi.waitFor(() => expect(freshControlPort.postMessage).toHaveBeenCalledOnce());
        respond(freshControlPort, {id: 3, accepted: true});
        respond(freshControlPort, {id: 3, result: expected});
        await expect(lookup).resolves.toBe(expected);
        expect(staleDirectPort.close).toHaveBeenCalledOnce();
        expect(staleControlPort.close).toHaveBeenCalledOnce();
        expect(Reflect.get(proxy, '_offscreenControlResponseHandlers').size).toBe(0);
    });

    test('clears direct lookup port immediately on directLookupClosed control signal', async () => {
        const controlPort = createPort();
        const directPort = createPort();
        const webExtension = {sendMessagePromise: vi.fn(async () => ({result: null}))};
        const proxy = new OffscreenProxy(/** @type {import('../ext/js/extension/web-extension.js').WebExtension} */ (/** @type {unknown} */ (webExtension)));
        await proxy.registerOffscreenPort(controlPort, directPort);

        // Worker fatal error signals directLookupClosed on the control port.
        controlPort.onmessage?.(new MessageEvent('message', {data: {directLookupClosed: true}}));
        expect(directPort.close).toHaveBeenCalledOnce();
        expect(controlPort.close).not.toHaveBeenCalled();

        const expected = {dictionaryEntries: [{id: 4}], originalTextLength: 2};
        const lookup = proxy.sendMessageViaPort({
            action: 'findTermsStructuredOffscreen',
            params: {mode: 'group', text: '日本', options: createPartialFindTermsOptions()},
        }, []);
        await vi.waitFor(() => expect(controlPort.postMessage).toHaveBeenCalledOnce());
        expect(directPort.postMessage).not.toHaveBeenCalled();
        respond(controlPort, {id: 1, accepted: true});
        respond(controlPort, {id: 1, result: expected});
        await expect(lookup).resolves.toBe(expected);
    });

    test('DictionaryRuntimeWorkerProxy relays fatal worker crash as DictionaryImportTransportError on response port', async () => {
        /** @type {Array<{listeners: Map<string, Set<(event: unknown) => void>>, postMessage: ReturnType<typeof vi.fn>, terminate: ReturnType<typeof vi.fn>}>} */
        const workers = [];
        class FakeRuntimeWorker {
            constructor() {
                /** @type {Map<string, Set<(event: unknown) => void>>} */
                this.listeners = new Map();
                this.postMessage = vi.fn();
                this.terminate = vi.fn();
                workers.push(this);
            }

            /**
             * @param {string} type
             * @param {(event: unknown) => void} listener
             */
            addEventListener(type, listener) {
                let set = this.listeners.get(type);
                if (typeof set === 'undefined') {
                    set = new Set();
                    this.listeners.set(type, set);
                }
                set.add(listener);
            }
        }
        vi.stubGlobal('Worker', FakeRuntimeWorker);
        try {
            const proxy = new DictionaryRuntimeWorkerProxy('/dictionary-worker.js');
            const channel = new MessageChannel();
            /** @type {Array<{type?: string, error?: {name?: string}}>} */
            const received = [];
            channel.port1.onmessage = (event) => {
                received.push(/** @type {{type?: string, error?: {name?: string}}} */ (event.data));
            };
            await proxy.sendMessageViaPort({
                action: 'importDictionaryOffscreen',
                params: {archiveContent: new Blob([]), details: /** @type {any} */ ({}), operationId: 'op-1'},
            }, [channel.port2]);

            // Trigger fatal error on the runtime worker mid-import.
            const worker = workers[0];
            for (const listener of worker.listeners.get('error') ?? []) {
                listener({message: 'worker crashed'});
            }

            await vi.waitFor(() => expect(received).toHaveLength(1));
            expect(received[0].type).toBe('error');
            expect(received[0].error?.name).toBe('DictionaryImportTransportError');
            channel.port1.close();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('DictionaryRuntimeWorkerProxy throws DictionaryImportNotAdmittedError without posting TransportError on synchronous post failure', async () => {
        class ThrowingRuntimeWorker {
            constructor() {
                this.postMessage = vi.fn(() => { throw new Error('post failed'); });
                this.terminate = vi.fn();
            }

            /** */
            addEventListener() {}
        }
        vi.stubGlobal('Worker', ThrowingRuntimeWorker);
        try {
            const proxy = new DictionaryRuntimeWorkerProxy('/dictionary-worker.js');
            const channel = new MessageChannel();
            /** @type {unknown[]} */
            const received = [];
            channel.port1.onmessage = (event) => { received.push(event.data); };
            await expect(proxy.sendMessageViaPort({
                action: 'importDictionaryOffscreen',
                params: {archiveContent: new Blob([]), details: /** @type {any} */ ({}), operationId: 'op-2'},
            }, [channel.port2])).rejects.toMatchObject({name: 'DictionaryImportNotAdmittedError'});
            await new Promise((resolve) => { setTimeout(resolve, 10); });
            expect(received).toEqual([]);
            channel.port1.close();
            channel.port2.close();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('OffscreenProxy._ensureOffscreenPort waits for an in-flight registration even when a port is already set', async () => {
        const proxy = new OffscreenProxy(/** @type {any} */ ({sendMessagePromise: vi.fn()}));
        const oldChannel = new MessageChannel();
        const newChannel = new MessageChannel();
        try {
            /** @type {() => void} */
            let finishRegistration = () => {};
            let registrationResolved = false;
            Reflect.set(proxy, '_currentOffscreenPort', oldChannel.port2);
            Reflect.set(proxy, '_registeringOffscreenPort', new Promise((resolve) => {
                finishRegistration = () => {
                    registrationResolved = true;
                    Reflect.set(proxy, '_currentOffscreenPort', newChannel.port2);
                    resolve(void 0);
                };
            }));

            let ensureDone = false;
            const ensurePromise = Reflect.get(proxy, '_ensureOffscreenPort').call(proxy).then(() => {
                ensureDone = true;
            });
            await Promise.resolve();
            expect(ensureDone).toBe(false);
            expect(registrationResolved).toBe(false);
            finishRegistration();
            await ensurePromise;
            expect(ensureDone).toBe(true);
            expect(Reflect.get(proxy, '_currentOffscreenPort')).toBe(newChannel.port2);
        } finally {
            oldChannel.port1.close();
            oldChannel.port2.close();
            newChannel.port1.close();
            newChannel.port2.close();
        }
    });

    test('OffscreenProxy._ensureOffscreenPort serializes multiple waiters after a prior registration settles without a port', async () => {
        const ch = new MessageChannel();
        let sendMessageCalls = 0;
        const sendMessagePromise = vi.fn(async () => {
            ++sendMessageCalls;
            await new Promise((resolve) => { setTimeout(resolve, 10); });
            await proxy.registerOffscreenPort(ch.port2);
            return {result: void 0};
        });
        const proxy = new OffscreenProxy(/** @type {any} */ ({sendMessagePromise}));
        Reflect.set(proxy, '_ensureOffscreenDocument', vi.fn(async () => {}));
        try {
            /** @type {() => void} */
            let finishInitial = () => {};
            Reflect.set(proxy, '_registeringOffscreenPort', new Promise((resolve) => {
                finishInitial = () => {
                    Reflect.set(proxy, '_registeringOffscreenPort', null);
                    resolve(void 0);
                };
            }));
            const waiterA = Reflect.get(proxy, '_ensureOffscreenPort').call(proxy);
            const waiterB = Reflect.get(proxy, '_ensureOffscreenPort').call(proxy);
            finishInitial();
            await Promise.all([waiterA, waiterB]);
            expect(sendMessageCalls).toBe(1);
            expect(Reflect.get(proxy, '_currentOffscreenPort')).toBe(ch.port2);
        } finally {
            ch.port1.close();
            ch.port2.close();
        }
    });

    test('OffscreenProxy clears directLookupPort immediately when directLookupClosed arrives on the direct port', async () => {
        const proxy = new OffscreenProxy(/** @type {any} */ ({sendMessagePromise: vi.fn()}));
        const control = new MessageChannel();
        const direct = new MessageChannel();
        try {
            await proxy.registerOffscreenPort(control.port2, direct.port2);
            expect(Reflect.get(proxy, '_directLookupPort')).toBe(direct.port2);
            direct.port1.postMessage({directLookupClosed: true});
            await vi.waitFor(() => expect(Reflect.get(proxy, '_directLookupPort')).toBeNull());
            expect(Reflect.get(proxy, '_currentOffscreenPort')).toBe(control.port2);
        } finally {
            control.port1.close();
            control.port2.close();
            direct.port1.close();
            direct.port2.close();
        }
    });

    test('OffscreenProxy forwards maintenance timeout to WebExtension.sendMessagePromise', async () => {
        const sendMessagePromise = vi.fn(async () => ({result: true}));
        const proxy = new OffscreenProxy(/** @type {any} */ ({sendMessagePromise}));
        vi.spyOn(/** @type {any} */ (proxy), '_ensureOffscreenDocument').mockResolvedValue(void 0);
        await proxy.sendMessagePromise({action: 'databasePurgeOffscreen'});
        expect(sendMessagePromise).toHaveBeenCalledWith({action: 'databasePurgeOffscreen'}, 305_000);
    });
});
