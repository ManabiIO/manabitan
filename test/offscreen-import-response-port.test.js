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

import {afterEach, describe, expect, test, vi} from 'vitest';
import {Offscreen} from '../ext/js/background/offscreen.js';

/**
 * @returns {Offscreen}
 */
function createOffscreenForInternalTests() {
    return /** @type {Offscreen} */ (Object.create(Offscreen.prototype));
}

/**
 * @param {string} name
 * @returns {Function}
 */
function getOffscreenMethod(name) {
    const method = /** @type {unknown} */ (Reflect.get(Offscreen.prototype, name));
    if (typeof method !== 'function') {
        throw new Error(`Expected Offscreen.${name} to be a function`);
    }
    return method;
}

describe('Offscreen import response port handling', () => {
    const importDictionaryOffscreenHandler = /** @type {(this: Offscreen, params: {operationId: string, archiveContent: Blob, details: import('dictionary-importer').ImportDetails}, ports: MessagePort[]) => void} */ (getOffscreenMethod('_importDictionaryOffscreenHandler'));

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('does not throw when error delivery to a dead import response port fails', async () => {
        const offscreen = createOffscreenForInternalTests();
        Reflect.set(offscreen, '_invokeDictionaryWorker', vi.fn(async () => {
            throw new Error('dictionary worker unavailable');
        }));
        const responsePort = {
            postMessage: vi.fn(() => {
                throw new Error('response port is closed');
            }),
            close: vi.fn(() => {
                throw new Error('response port close failed');
            }),
        };
        const typedResponsePort = /** @type {MessagePort} */ (/** @type {unknown} */ (responsePort));

        expect(importDictionaryOffscreenHandler.call(
            offscreen,
            {
                operationId: `${Date.now()}:test`,
                archiveContent: new Blob(['dictionary']),
                details: /** @type {import('dictionary-importer').ImportDetails} */ ({}),
            },
            [typedResponsePort],
        )).toBeUndefined();

        await vi.waitFor(() => expect(responsePort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'error',
        })));
        expect(responsePort.close).toHaveBeenCalledTimes(1);
    });

    test('fails and closes response port when worker sends end without terminal completion', async () => {
        const offscreen = createOffscreenForInternalTests();
        /** @type {MessagePort|null} */
        let workerPort = null;
        Reflect.set(offscreen, '_invokeDictionaryWorker', vi.fn(async (_action, _params, transfers) => {
            workerPort = /** @type {MessagePort} */ (transfers[0]);
            workerPort.postMessage({type: 'end'});
        }));
        const responsePort = {
            postMessage: vi.fn(),
            close: vi.fn(),
        };
        const typedResponsePort = /** @type {MessagePort} */ (/** @type {unknown} */ (responsePort));

        importDictionaryOffscreenHandler.call(
            offscreen,
            {
                operationId: `${Date.now()}:end-without-terminal`,
                archiveContent: new Blob(['dictionary']),
                details: /** @type {import('dictionary-importer').ImportDetails} */ ({}),
            },
            [typedResponsePort],
        );

        await vi.waitFor(() => expect(responsePort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'error',
            error: expect.objectContaining({name: 'DictionaryImportTransportError'}),
        })));
        expect(responsePort.close).toHaveBeenCalledTimes(1);
        expect(workerPort).not.toBeNull();
    });

    test('does not drop a valid complete response on a 0ms timer race after non-terminal messageerror', async () => {
        const NativeMessageChannel = globalThis.MessageChannel;
        /** @type {{port1: MessagePort|null, workerPort: MessagePort|null}} */
        const captured = {port1: null, workerPort: null};
        vi.stubGlobal('MessageChannel', class extends NativeMessageChannel {
            constructor() {
                super();
                captured.port1 = this.port1;
            }
        });
        try {
            const offscreen = createOffscreenForInternalTests();
            Reflect.set(offscreen, '_invokeDictionaryWorker', vi.fn(async (_action, _params, transfers) => {
                captured.workerPort = /** @type {MessagePort} */ (transfers[0]);
                // Trigger a non-terminal messageerror on port1 before RPC settles, arming the fallback timer.
                captured.port1?.onmessageerror?.(new MessageEvent('messageerror'));
            }));
            const responsePort = {
                postMessage: vi.fn(),
                close: vi.fn(),
            };
            const typedResponsePort = /** @type {MessagePort} */ (/** @type {unknown} */ (responsePort));

            importDictionaryOffscreenHandler.call(
                offscreen,
                {
                    operationId: `${Date.now()}:complete-after-messageerror`,
                    archiveContent: new Blob(['dictionary']),
                    details: /** @type {import('dictionary-importer').ImportDetails} */ ({}),
                },
                [typedResponsePort],
            );

            await vi.waitFor(() => expect(captured.workerPort).not.toBeNull());
            // Wait past a 0ms timer turn while still inside the 250ms fallback grace window.
            await new Promise((resolve) => { setTimeout(resolve, 15); });
            captured.workerPort?.postMessage({type: 'complete', result: {summary: {title: 'Test'}}});
            captured.workerPort?.postMessage({type: 'end'});

            await vi.waitFor(() => expect(responsePort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
                type: 'complete',
                result: {summary: {title: 'Test'}},
            })));
            expect(responsePort.close).toHaveBeenCalledTimes(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('_createAndRegisterPort coalesces concurrent startup/recovery calls without double-rotating, while forceReregister runs a second pass', async () => {
        const createAndRegisterPort = /** @type {(this: Offscreen, forceReregister?: boolean) => Promise<void>} */ (getOffscreenMethod('_createAndRegisterPort'));
        const offscreen = createOffscreenForInternalTests();
        Reflect.set(offscreen, '_registerPortPromise', null);
        Reflect.set(offscreen, '_registerPortPending', false);
        /** @type {Array<() => void>} */
        const resolvers = [];
        const onceSpy = vi.fn(() => new Promise((resolve) => {
            resolvers.push(() => resolve(void 0));
        }));
        Reflect.set(offscreen, '_createAndRegisterPortOnce', onceSpy);

        // Two non-forced calls (e.g. prepare() + createAndRegisterPortOffscreen) must coalesce into one registration.
        const first = createAndRegisterPort.call(offscreen, false);
        const second = createAndRegisterPort.call(offscreen, false);
        expect(onceSpy).toHaveBeenCalledTimes(1);
        resolvers.shift()?.();
        await Promise.all([first, second]);
        expect(onceSpy).toHaveBeenCalledTimes(1);

        // A forced call (controllerchange) while a registration is in flight must trigger one follow-up pass.
        const third = createAndRegisterPort.call(offscreen, false);
        const fourth = createAndRegisterPort.call(offscreen, true);
        expect(onceSpy).toHaveBeenCalledTimes(2);
        resolvers.shift()?.();
        await vi.waitFor(() => expect(onceSpy).toHaveBeenCalledTimes(3));
        resolvers.shift()?.();
        await Promise.all([third, fourth]);
        expect(onceSpy).toHaveBeenCalledTimes(3);
    });
});
