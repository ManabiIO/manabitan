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

import {ExtensionError} from '../core/extension-error.js';
import {reportDiagnostics} from '../core/diagnostics-reporter.js';
import {log} from '../core/log.js';
import {isObjectNotArray} from '../core/object-utilities.js';
import {base64ToArrayBuffer} from '../data/array-buffer-util.js';
import {getDictionaryRuntimeActionPolicy} from './dictionary-runtime-action-policy.js';
import {DictionaryWorkerClient} from './dictionary-worker-client.js';
import {createImportResponsePortRelay} from './import-response-port-relay.js';

const offscreenControlRequestTimeoutMs = 30_000;
const offscreenMaintenanceMessageTimeoutMs = 305_000;
const offscreenRetriedLookupRequestTimeoutMs = 65_000;
const offscreenLookupAcceptanceTimeoutMs = 3_000;

class OffscreenControlTransportError extends Error {
    /**
     * @param {string} message
     * @param {{cause?: unknown}} [options]
     */
    constructor(message, options) {
        super(message, options);
        /** @type {string} */
        this.name = 'OffscreenControlTransportError';
    }
}

/** A local failure proven to precede transfer of an import to its runtime. */
export class DictionaryImportNotAdmittedError extends Error {
    /**
     * @param {unknown} cause
     */
    constructor(cause) {
        super(cause instanceof Error ? cause.message : 'Dictionary import was not admitted', {cause});
        /** @type {string} */
        this.name = 'DictionaryImportNotAdmittedError';
    }
}

/**
 * This class is responsible for creating and communicating with an offscreen document.
 * This offscreen document is used to solve three issues:
 *
 * - Provide clipboard access for the `ClipboardReader` class in the context of a MV3 extension.
 *   The background service workers doesn't have access a webpage to read the clipboard from,
 *   so it must be done in the offscreen page.
 *
 * - Create a worker for image rendering, which both selects the images from the database,
 *   decodes/rasterizes them, and then sends (= postMessage transfers) them back to a worker
 *   in the popup to be rendered onto OffscreenCanvas.
 *
 * - Provide a longer lifetime for the dictionary database. The background service worker can be
 *   terminated by the web browser, which means that when it restarts, it has to go through its
 *   initialization process again. This initialization process can take a non-trivial amount of
 *   time, which is primarily caused by the startup of the IndexedDB database, especially when a
 *   large amount of dictionary data is installed.
 *
 *   The offscreen document stays alive longer, potentially forever, which may be an artifact of
 *   the clipboard access it requests in the `reasons` parameter. Therefore, this initialization
 *   process should only take place once, or at the very least, less frequently than the service
 *   worker.
 *
 *   The long lifetime of the offscreen document is not guaranteed by the spec, which could
 *   result in this code functioning poorly in the future if a web browser vendor changes the
 *   APIs or the implementation substantially, and this is even referenced on the Chrome
 *   developer website.
 * @see https://developer.chrome.com/blog/Offscreen-Documents-in-Manifest-v3
 * @see https://developer.chrome.com/docs/extensions/reference/api/offscreen
 */
export class OffscreenProxy {
    /**
     * @param {import('../extension/web-extension.js').WebExtension} webExtension
     */
    constructor(webExtension) {
        /** @type {import('../extension/web-extension.js').WebExtension} */
        this._webExtension = webExtension;
        /** @type {Map<string, {cancelled: boolean}>} */
        this._pendingImportOperations = new Map();
        /** @type {?Promise<void>} */
        this._creatingOffscreen = null;

        /** @type {?MessagePort} */
        this._currentOffscreenPort = null;
        /** @type {?MessagePort} */
        this._directLookupPort = null;
        /** @type {?Promise<void>} */
        this._registeringOffscreenPort = null;
        /** @type {Promise<void>} */
        this._offscreenPortReadyPromise = Promise.resolve();
        /** @type {null|(() => void)} */
        this._resolveOffscreenPortReady = null;
        /** @type {number} */
        this._offscreenControlRequestId = 0;
        /** @type {Map<number, {port: MessagePort, accept: (() => void)|null, resolve: (value: unknown) => void, reject: (reason?: unknown) => void}>} */
        this._offscreenControlResponseHandlers = new Map();
        /** @type {import('offscreen').TermContentOptimizationState|undefined} */
        this._termContentOptimizationState = void 0;
        /** @type {boolean|null} */
        this._freshRuntimeSession = null;
        this._resetOffscreenPortReadyPromise();
    }

    /**
     * @returns {boolean}
     */
    isFreshRuntimeSession() {
        return this._freshRuntimeSession === true;
    }

    /**
     * @param {import('offscreen').TermContentOptimizationState} state
     */
    setTermContentOptimizationState(state) {
        this._termContentOptimizationState = state;
        // The ordinary startup/foreground paths own offscreen creation.
        try {
            this._webExtension.sendMessageIgnoreResponse({action: 'setTermContentOptimizationHoldOffscreen', optimizationState: state});
        } catch (error) {
            reportDiagnostics('term-content-optimization-control-deferred', {error: error instanceof Error ? error.message : String(error)});
        }
    }

    /**
     * @see https://developer.chrome.com/docs/extensions/reference/offscreen/
     */
    async prepare() {
        await this._ensureOffscreenDocument();
        await this._ensureOffscreenPort();
    }

    /**
     * @returns {Promise<void>}
     */
    async _ensureOffscreenDocument() {
        if (this._creatingOffscreen !== null) {
            await this._creatingOffscreen;
            return;
        }
        // Coalesce the existence probe as well as creation so two delayed
        // negative probes cannot race into duplicate createDocument calls.
        const creatingPromise = (async () => {
            if (await this._hasOffscreenDocument()) {
                if (this._freshRuntimeSession === null) {
                    this._freshRuntimeSession = false;
                }
                return;
            }
            const port = this._currentOffscreenPort;
            if (port !== null) { this._clearCurrentOffscreenPort(port); }
            await chrome.offscreen.createDocument({
                url: 'offscreen.html',
                reasons: [
                    /** @type {chrome.offscreen.Reason} */ ('CLIPBOARD'),
                ],
                justification: 'Access to the clipboard',
            });
            this._freshRuntimeSession = true;
        })();
        this._creatingOffscreen = creatingPromise;
        try {
            await creatingPromise;
        } finally {
            if (this._creatingOffscreen === creatingPromise) {
                this._creatingOffscreen = null;
            }
        }
    }

    /**
     * @returns {void}
     */
    _resetOffscreenPortReadyPromise() {
        this._offscreenPortReadyPromise = new Promise((resolve) => {
            this._resolveOffscreenPortReady = resolve;
        });
    }

    /**
     * @returns {Promise<void>}
     */
    async _ensureOffscreenPort() {
        // Develop's acknowledged control protocol detects a silently stale port
        // itself, so avoid a getContexts preflight on every healthy request.
        while (this._registeringOffscreenPort !== null) {
            await this._registeringOffscreenPort;
            if (this._currentOffscreenPort !== null) { return; }
        }
        if (this._currentOffscreenPort !== null) { return; }
        const registeringPromise = (async () => {
            await this._ensureOffscreenDocument();
            if (this._currentOffscreenPort !== null) { return; }
            const response = await this._webExtension.sendMessagePromise({action: 'createAndRegisterPortOffscreen'});
            this._getMessageResponseResult(/** @type {import('core').Response<void>} */ (response));
            /** @type {ReturnType<typeof setTimeout>|undefined} */
            let timeout;
            try {
                await Promise.race([
                    this._offscreenPortReadyPromise,
                    new Promise((resolve, reject) => {
                        timeout = setTimeout(() => reject(new Error('Timed out waiting for offscreen control port registration')), 5000);
                    }),
                ]);
            } finally {
                clearTimeout(timeout);
            }
        })();
        this._registeringOffscreenPort = registeringPromise;
        try {
            await registeringPromise;
        } finally {
            if (this._registeringOffscreenPort === registeringPromise) {
                this._registeringOffscreenPort = null;
            }
        }
    }

    /**
     * @param {MessagePort} port
     * @returns {void}
     */
    _clearCurrentOffscreenPort(port) {
        if (this._currentOffscreenPort !== port) {
            return;
        }
        this._currentOffscreenPort = null;
        if (this._directLookupPort !== null) {
            this._clearDirectLookupPort(this._directLookupPort);
        }
        this._resetOffscreenPortReadyPromise();
        const error = new OffscreenControlTransportError('Offscreen control port disconnected');
        for (const [id, handler] of this._offscreenControlResponseHandlers) {
            if (handler.port !== port) { continue; }
            this._offscreenControlResponseHandlers.delete(id);
            handler.reject(error);
        }
        try {
            port.close();
        } catch (_) {
            // Ignore close failures for dead ports.
        }
    }

    /**
     * @returns {Promise<boolean>}
     */
    async _hasOffscreenDocument() {
        const offscreenUrl = chrome.runtime.getURL('offscreen.html');
        if (!chrome.runtime.getContexts) { // Chrome version below 116
            // Clients: https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerGlobalScope/clients
            // @ts-expect-error - Types not set up for service workers yet
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            const matchedClients = await clients.matchAll();
            // @ts-expect-error - Types not set up for service workers yet
            return await matchedClients.some((client) => client.url === offscreenUrl);
        }

        const contexts = await chrome.runtime.getContexts({
            contextTypes: [
                /** @type {chrome.runtime.ContextType} */ ('OFFSCREEN_DOCUMENT'),
            ],
            documentUrls: [offscreenUrl],
        });
        return contexts.length > 0;
    }

    /**
     * @template {import('offscreen').ApiNames} TMessageType
     * @param {import('offscreen').ApiMessage<TMessageType>} message
     * @returns {Promise<import('offscreen').ApiReturn<TMessageType>>}
     */
    async sendMessagePromise(message) {
        if (message.action === 'cancelDictionaryImportOffscreen') {
            const params = /** @type {import('offscreen').ApiParams<'cancelDictionaryImportOffscreen'>} */ (message.params);
            if (params?.lookupOnly !== true && typeof params?.operationId === 'string') {
                const operation = this._pendingImportOperations?.get(params.operationId);
                if (operation) { operation.cancelled = true; }
            }
        }
        if (message.action === 'getDictionaryMaintenanceStatusOffscreen') {
            // A missing document is unavailable to this observer. Only normal
            // runtime traffic owns document creation and control-state replay.
            const response = await this._webExtension.sendMessagePromise(message);
            return this._getMessageResponseResult(/** @type {import('core').Response<import('offscreen').ApiReturn<TMessageType>>} */ (response));
        }
        await this._ensureOffscreenDocument();
        const payload = {...message, ...(this._termContentOptimizationState ? {optimizationState: this._termContentOptimizationState} : {})};
        const policy = getDictionaryRuntimeActionPolicy(message.action);
        const response = policy.timeoutClass === 'maintenance' ?
            await this._webExtension.sendMessagePromise(payload, offscreenMaintenanceMessageTimeoutMs) :
            await this._webExtension.sendMessagePromise(payload);
        return this._getMessageResponseResult(/** @type {import('core').Response<import('offscreen').ApiReturn<TMessageType>>} */ (response));
    }

    /**
     * @template [TReturn=unknown]
     * @param {import('core').Response<TReturn>} response
     * @returns {TReturn}
     * @throws {Error}
     */
    _getMessageResponseResult(response) {
        const runtimeError = chrome.runtime.lastError;
        if (typeof runtimeError !== 'undefined') {
            throw new Error(runtimeError.message);
        }
        if (!isObjectNotArray(response)) {
            throw new Error('Offscreen document did not respond');
        }
        const responseError = response.error;
        if (responseError) {
            throw ExtensionError.deserialize(responseError);
        }
        return response.result;
    }

    /**
     * @param {MessagePort} port
     * @param {?MessagePort} [directLookupPort=null]
     */
    async registerOffscreenPort(port, directLookupPort = null) {
        /** @type {(event: MessageEvent<{id?: number, result?: unknown, error?: import('core').SerializedError}>) => void} */
        const onMessage = (event) => { this._onOffscreenControlMessage(port, event); };
        port.onmessage = onMessage;
        port.onmessageerror = () => {
            this._clearCurrentOffscreenPort(port);
        };
        if (this._currentOffscreenPort && this._currentOffscreenPort !== port) {
            this._clearCurrentOffscreenPort(this._currentOffscreenPort);
        }
        this._currentOffscreenPort = port;
        if (this._directLookupPort !== null && this._directLookupPort !== directLookupPort) {
            this._clearDirectLookupPort(this._directLookupPort);
        }
        if (directLookupPort !== null) {
            /** @type {(event: MessageEvent<{id?: number, accepted?: boolean, result?: unknown, error?: import('core').SerializedError}>) => void} */
            const onDirectMessage = (event) => { this._onOffscreenControlMessage(directLookupPort, event); };
            directLookupPort.onmessage = onDirectMessage;
            directLookupPort.onmessageerror = () => { this._clearDirectLookupPort(directLookupPort); };
            this._directLookupPort = directLookupPort;
        }
        this._resolveOffscreenPortReady?.();
        this._resolveOffscreenPortReady = null;
    }

    /**
     * @param {MessagePort} port
     * @returns {void}
     */
    _clearDirectLookupPort(port) {
        if (this._directLookupPort !== port) { return; }
        this._directLookupPort = null;
        const error = new OffscreenControlTransportError('Direct lookup port disconnected');
        for (const [id, handler] of this._offscreenControlResponseHandlers) {
            if (handler.port !== port) { continue; }
            this._offscreenControlResponseHandlers.delete(id);
            handler.reject(error);
        }
        try {
            port.close();
        } catch (_) {
            // Ignore close failures for dead ports.
        }
    }

    /**
     * When you need to transfer Transferable objects, you can use this method which uses postMessage over the MessageChannel port established with the offscreen document.
     * @template {import('offscreen').McApiNames} TMessageType
     * @param {import('offscreen').McApiMessage<TMessageType>} message
     * @param {Transferable[]} transfers
     * @returns {Promise<import('offscreen').McApiReturn<TMessageType>>}
     */
    async sendMessageViaPort(message, transfers) {
        const operationId = message.action === 'importDictionaryOffscreen' ?
            /** @type {import('offscreen').McApiParams<'importDictionaryOffscreen'>} */ (message.params).operationId :
            null;
        const operation = {cancelled: false};
        if (operationId !== null) {
            this._pendingImportOperations ??= new Map();
            if (this._pendingImportOperations.has(operationId)) { throw new DictionaryImportNotAdmittedError(new Error('Duplicate dictionary import operation ID')); }
            if (this._pendingImportOperations.size >= 128) { throw new DictionaryImportNotAdmittedError(new Error('Dictionary import handoff registry is full')); }
            this._pendingImportOperations.set(operationId, operation);
        }
        let dispatchAttempted = false;
        try {
            const tryDirectFirst = (
                message.action === 'findTermsStructuredOffscreen' &&
                transfers.length === 0 &&
                this._directLookupPort !== null
            );
            const attemptCount = transfers.length === 0 ? (tryDirectFirst ? 3 : 2) : 1;
            for (let attempt = 0; attempt < attemptCount; ++attempt) {
                /** @type {MessagePort|null} */
                let port = null;
                try {
                    try {
                        await this._ensureOffscreenPort();
                    } catch (initialError) {
                        reportDiagnostics('offscreen-control-runtime-recovery', {
                            action: message.action,
                            attempt: attempt + 1,
                            reason: initialError instanceof Error ? initialError.message : String(initialError),
                        });
                        await this.prepare();
                    }
                    port = (
                        attempt === 0 &&
                        tryDirectFirst &&
                        this._directLookupPort !== null
                    ) ?
                        this._directLookupPort :
                        this._currentOffscreenPort;
                    if (port === null) {
                        throw new OffscreenControlTransportError('Offscreen control port is unavailable');
                    }
                    if (operation.cancelled) { throw new Error('Dictionary import cancelled before runtime admission'); }
                    dispatchAttempted = true;
                    return /** @type {import('offscreen').McApiReturn<TMessageType>} */ (
                        await this._sendOffscreenControlMessage(port, /** @type {import('offscreen').McApiMessageAny} */ ({...message, ...(this._termContentOptimizationState ? {optimizationState: this._termContentOptimizationState} : {})}), transfers)
                    );
                } catch (error) {
                    const transportCause = error instanceof DictionaryImportNotAdmittedError ? error.cause : error;
                    const transportError = transportCause instanceof OffscreenControlTransportError ?
                        transportCause :
                        (port === null ? new OffscreenControlTransportError('Failed to establish offscreen control transport', {cause: error}) : null);
                    if (transportError === null) {
                        throw error;
                    }
                    if (port !== null) {
                        if (port === this._directLookupPort) {
                            this._clearDirectLookupPort(port);
                        } else {
                            this._clearCurrentOffscreenPort(port);
                        }
                    }
                    if (attempt + 1 >= attemptCount) {
                        if (error instanceof DictionaryImportNotAdmittedError) { throw error; }
                        throw transportError;
                    }
                }
            }
        } catch (error) {
            if (operationId !== null && !dispatchAttempted) { throw new DictionaryImportNotAdmittedError(error); }
            throw error;
        } finally {
            if (operationId !== null) { this._pendingImportOperations.delete(operationId); }
        }
    }

    /**
     * @param {MessagePort} port
     * @param {import('offscreen').McApiMessageAny} message
     * @param {Transferable[]} transfers
     * @returns {Promise<unknown>}
     */
    async _sendOffscreenControlMessage(port, message, transfers) {
        const id = ++this._offscreenControlRequestId;
        const isStructuredLookup = message.action === 'findTermsStructuredOffscreen';
        const isDirectLookup = isStructuredLookup && port === this._directLookupPort;
        const timeoutMs = isStructuredLookup ?
            (isDirectLookup ? offscreenControlRequestTimeoutMs : offscreenRetriedLookupRequestTimeoutMs) :
            offscreenControlRequestTimeoutMs;
        return await new Promise((resolve, reject) => {
            /** @type {ReturnType<typeof globalThis.setTimeout>|null} */
            let acceptanceTimeoutId = null;
            const clearTimers = () => {
                globalThis.clearTimeout(timeoutId);
                if (acceptanceTimeoutId !== null) {
                    globalThis.clearTimeout(acceptanceTimeoutId);
                    acceptanceTimeoutId = null;
                }
            };
            const timeoutId = globalThis.setTimeout(() => {
                const handler = this._offscreenControlResponseHandlers.get(id);
                if (typeof handler === 'undefined') { return; }
                this._offscreenControlResponseHandlers.delete(id);
                handler.reject(new OffscreenControlTransportError(
                    `Timed out waiting for offscreen control response to ${message.action} after ${String(timeoutMs)}ms`,
                ));
            }, timeoutMs);
            if (isStructuredLookup) {
                acceptanceTimeoutId = globalThis.setTimeout(() => {
                    const handler = this._offscreenControlResponseHandlers.get(id);
                    if (typeof handler === 'undefined') { return; }
                    this._offscreenControlResponseHandlers.delete(id);
                    handler.reject(new OffscreenControlTransportError(
                        `Timed out waiting for offscreen control acceptance of ${message.action} after ${String(offscreenLookupAcceptanceTimeoutMs)}ms`,
                    ));
                }, offscreenLookupAcceptanceTimeoutMs);
            }
            this._offscreenControlResponseHandlers.set(id, {
                port,
                accept: isStructuredLookup ?
() => {
    if (acceptanceTimeoutId !== null) {
        globalThis.clearTimeout(acceptanceTimeoutId);
        acceptanceTimeoutId = null;
    }
} :
null,
                resolve: (value) => {
                    clearTimers();
                    resolve(value);
                },
                reject: (reason) => {
                    clearTimers();
                    reject(reason);
                },
            });
            try {
                port.postMessage({...message, id}, transfers);
            } catch (error) {
                this._offscreenControlResponseHandlers.delete(id);
                clearTimers();
                // Structured-clone rejection happens before delivery and says
                // nothing about the shared port or other admitted requests.
                const cloneFailure = typeof error === 'object' && error !== null && 'name' in error && error.name === 'DataCloneError';
                const sendError = cloneFailure ? error : new OffscreenControlTransportError('Failed to send offscreen control message', {cause: error});
                reject(message.action === 'importDictionaryOffscreen' ? new DictionaryImportNotAdmittedError(sendError) : sendError);
            }
        });
    }

    /**
     * @param {MessagePort} port
     * @param {MessageEvent<{id?: number, accepted?: boolean, directLookupClosed?: boolean, result?: unknown, error?: import('core').SerializedError}>} event
     * @returns {void}
     */
    _onOffscreenControlMessage(port, event) {
        const isControlPort = port === this._currentOffscreenPort;
        const isDirectLookupPort = port === this._directLookupPort;
        if (!isControlPort && !isDirectLookupPort) { return; }
        if ((isControlPort || isDirectLookupPort) && event.data?.directLookupClosed === true) {
            if (this._directLookupPort !== null) {
                this._clearDirectLookupPort(this._directLookupPort);
            }
            return;
        }
        const clearPort = () => {
            if (isDirectLookupPort) {
                this._clearDirectLookupPort(port);
            } else {
                this._clearCurrentOffscreenPort(port);
            }
        };
        const id = typeof event.data?.id === 'number' ? event.data.id : null;
        if (id === null) {
            clearPort();
            return;
        }
        const handler = this._offscreenControlResponseHandlers.get(id);
        if (typeof handler === 'undefined' || handler.port !== port) {
            reportDiagnostics('offscreen-control-unmatched-response', {id});
            clearPort();
            return;
        }
        if (event.data?.accepted === true) {
            if (
                handler.accept === null ||
                typeof event.data?.error !== 'undefined' ||
                typeof event.data?.result !== 'undefined'
            ) {
                handler.reject(new OffscreenControlTransportError('Invalid offscreen control acceptance response'));
                this._offscreenControlResponseHandlers.delete(id);
                clearPort();
                return;
            }
            handler.accept();
            return;
        }
        this._offscreenControlResponseHandlers.delete(id);
        if (typeof event.data?.error !== 'undefined') {
            try {
                handler.reject(ExtensionError.deserialize(event.data.error));
            } catch (error) {
                handler.reject(new OffscreenControlTransportError('Invalid offscreen control error response', {cause: error}));
                clearPort();
            }
            return;
        }
        handler.resolve(event.data?.result);
    }
}

/**
 * @typedef {{
 *   sendMessagePromise: (message: import('offscreen').ApiMessageAny) => Promise<unknown>,
 *   sendMessageViaPort: (message: import('offscreen').McApiMessageAny, transfers: Transferable[]) => Promise<unknown>,
 *   isFreshRuntimeSession?: () => boolean
 * }} DictionaryRuntimeMessenger
 */

export class DictionaryRuntimeWorkerProxy {
    /**
     * @param {string} workerPath
     */
    constructor(workerPath) {
        /** @type {Set<(error: Error) => void>} */
        this._activeImportErrorReporters = new Set();
        /** @type {DictionaryWorkerClient} */
        this._client = new DictionaryWorkerClient(workerPath, {
            context: 'Dictionary runtime worker',
            onFatalError: (error) => {
                const reporters = [...this._activeImportErrorReporters];
                this._activeImportErrorReporters.clear();
                for (const report of reporters) {
                    try {
                        report(error);
                    } catch (_) {
                        // NOP
                    }
                }
            },
        });
        /** @type {import('offscreen').TermContentOptimizationState|undefined} */
        this._termContentOptimizationState = void 0;
    }

    /**
     * @returns {boolean}
     */
    isFreshRuntimeSession() {
        return true;
    }

    /**
     * @param {import('offscreen').TermContentOptimizationState} state
     */
    setTermContentOptimizationState(state) {
        this._termContentOptimizationState = state;
        this._client.notifyTermContentOptimizationState(state);
    }

    /**
     * @template [TReturn=unknown]
     * @param {import('offscreen').ApiMessageAny} message
     * @returns {Promise<TReturn>}
     */
    async sendMessagePromise(message) {
        const payload = /** @type {{action?: string, params?: unknown}} */ (
            typeof message === 'object' && message !== null && !Array.isArray(message) ? message : {}
        );
        const action = payload.action ?? '';
        if (action === 'getDictionaryMaintenanceStatusOffscreen') {
            return await this._client.invoke(action, /** @type {import('core').SerializableObject} */ (payload.params));
        }
        return await this._client.invoke(
            action,
            /** @type {import('core').SerializableObject} */ ({...(/** @type {import('core').SerializableObject} */ (payload.params)), ...(this._termContentOptimizationState && {optimizationState: this._termContentOptimizationState})}),
        );
    }

    /**
     * @template [TReturn=unknown]
     * @param {import('offscreen').McApiMessageAny} message
     * @param {Transferable[]} transfers
     * @returns {Promise<TReturn>}
     */
    async sendMessageViaPort(message, transfers) {
        const payload = /** @type {{action?: string, params?: unknown}} */ (
            typeof message === 'object' && message !== null && !Array.isArray(message) ? message : {}
        );
        const action = payload.action ?? '';
        const params = /** @type {import('core').SerializableObject} */ ({...(/** @type {import('core').SerializableObject} */ (payload.params)), ...(this._termContentOptimizationState && {optimizationState: this._termContentOptimizationState})});
        if (getDictionaryRuntimeActionPolicy(action).concurrency === 'streamed-import') {
            if (transfers.length > 0 && transfers[0] instanceof MessagePort) {
                /** @type {((error: Error) => void)|null} */
                let fatalErrorReporter = null;
                const relay = createImportResponsePortRelay(transfers[0], {
                    onTerminal: () => {
                        if (fatalErrorReporter !== null) {
                            this._activeImportErrorReporters?.delete(fatalErrorReporter);
                        }
                    },
                });
                fatalErrorReporter = relay.reportFatalError;
                try {
                    this._client.post(action, params, [relay.workerPort, ...transfers.slice(1)], relay.onWorkerSettled);
                } catch (error) {
                    relay.abortBeforeAdmit();
                    // post is synchronous: a throw proves no worker owns this request.
                    throw new DictionaryImportNotAdmittedError(error);
                }
                if (!relay.isSettled()) {
                    this._activeImportErrorReporters ??= new Set();
                    this._activeImportErrorReporters.add(fatalErrorReporter);
                }
                return /** @type {TReturn} */ (void 0);
            }
            try {
                this._client.post(action, params, transfers);
            } catch (error) {
                // post is synchronous: a throw proves no worker owns this request.
                throw new DictionaryImportNotAdmittedError(error);
            }
            return /** @type {TReturn} */ (void 0);
        }
        return await this._client.invoke(action, params, transfers);
    }
}

export class DictionaryDatabaseProxy {
    /**
     * @param {DictionaryRuntimeMessenger} offscreen
     */
    constructor(offscreen) {
        /** @type {DictionaryRuntimeMessenger} */
        this._offscreen = offscreen;
        /** @type {boolean} */
        this._isPrepared = false;
        /** @type {boolean} */
        this._usesFallbackStorage = false;
        /** @type {unknown} */
        this._openStorageDiagnostics = null;
    }

    /**
     * @returns {Promise<void>}
     */
    async _refreshRuntimeState() {
        const state = /** @type {{isPrepared?: boolean, usesFallbackStorage?: boolean, openStorageDiagnostics?: unknown}|null} */ (
            await this._offscreen.sendMessagePromise({action: 'getDatabaseRuntimeStateOffscreen'})
        );
        this._isPrepared = state?.isPrepared === true;
        this._usesFallbackStorage = state?.usesFallbackStorage === true;
        this._openStorageDiagnostics = state?.openStorageDiagnostics ?? null;
    }

    /**
     * @returns {Promise<void>}
     */
    async prepare() {
        await this._offscreen.sendMessagePromise({action: 'databasePrepareOffscreen'});
        await this._refreshRuntimeState();
    }

    /**
     * @returns {Promise<void>}
     */
    async refreshConnection() {
        await this._offscreen.sendMessagePromise({action: 'databaseRefreshOffscreen'});
        await this._refreshRuntimeState();
    }

    /**
     * Imports execute on the same dictionary worker and database instance used
     * by lookups. Successful completion proves that instance is prepared, so
     * retain its newly built indexes and warm OPFS handles without another
     * queued control request.
     * @returns {Promise<void>}
     */
    async adoptCurrentConnectionAfterImport() {
        this._isPrepared = true;
    }

    /**
     * @param {boolean} suspended
     * @returns {Promise<void>}
     */
    async setSuspended(suspended) {
        await this._offscreen.sendMessagePromise({action: 'databaseSetSuspendedOffscreen', params: {suspended}});
        await this._refreshRuntimeState();
    }

    /**
     * @returns {boolean}
     */
    isPrepared() {
        return this._isPrepared;
    }

    /**
     * @returns {boolean}
     */
    usesFallbackStorage() {
        return this._usesFallbackStorage;
    }

    /**
     * @returns {unknown}
     */
    getOpenStorageDiagnostics() {
        if (this._openStorageDiagnostics === null || typeof this._openStorageDiagnostics !== 'object') {
            return null;
        }
        return {...(/** @type {Record<string, unknown>} */ (this._openStorageDiagnostics))};
    }

    /**
     * @returns {Promise<import('dictionary-importer').Summary[]>}
     */
    async getDictionaryInfo() {
        return /** @type {Promise<import('dictionary-importer').Summary[]>} */ (this._offscreen.sendMessagePromise({action: 'getDictionaryInfoOffscreen'}));
    }

    /**
     * @param {string} dictionaryTitle
     * @param {number} [_progressRate]
     * @param {import('dictionary-database').DeleteDictionaryProgressCallback} [_onProgress]
     * @param {string} [expectedGenerationId]
     * @returns {Promise<void>}
     */
    async deleteDictionary(dictionaryTitle, _progressRate = 1000, _onProgress = () => {}, expectedGenerationId) {
        await this._offscreen.sendMessagePromise({action: 'deleteDictionaryOffscreen', params: {dictionaryTitle, expectedGenerationId}});
    }

    /**
     * @param {string} fromDictionaryTitle
     * @param {string} toDictionaryTitle
     * @param {import('dictionary-importer').Summary|null} [summaryOverride]
     * @param {string|null} [replacedDictionaryTitle]
     * @param {string} [expectedGenerationId]
     * @returns {Promise<void>}
     */
    async replaceDictionaryTitle(fromDictionaryTitle, toDictionaryTitle, summaryOverride = null, replacedDictionaryTitle = null, expectedGenerationId) {
        await this._offscreen.sendMessagePromise({
            action: 'replaceDictionaryTitleOffscreen',
            params: {
                fromDictionaryTitle,
                toDictionaryTitle,
                summaryOverride,
                replacedDictionaryTitle,
                expectedGenerationId,
            },
        });
    }

    /**
     * @param {string[]} dictionaryNames
     * @param {boolean} getTotal
     * @returns {Promise<import('dictionary-database').DictionaryCounts>}
     */
    async getDictionaryCounts(dictionaryNames, getTotal) {
        return /** @type {Promise<import('dictionary-database').DictionaryCounts>} */ (this._offscreen.sendMessagePromise({action: 'getDictionaryCountsOffscreen', params: {dictionaryNames, getTotal}}));
    }

    /**
     * @param {string} dictionaryTitle
     * @returns {Promise<import('dictionary-database').DictionaryTermProbe|null>}
     */
    async getDictionaryTermProbe(dictionaryTitle) {
        return /** @type {Promise<import('dictionary-database').DictionaryTermProbe|null>} */ (
            this._offscreen.sendMessagePromise({action: 'getDictionaryTermProbeOffscreen', params: {dictionaryTitle}})
        );
    }

    /**
     * @param {string[]} termList
     * @param {import('dictionary-database').DictionarySet} dictionaries
     * @param {import('dictionary-database').MatchType} matchType
     * @returns {Promise<import('dictionary-database').TermEntry[]>}
     */
    async findTermsBulk(termList, dictionaries, matchType) {
        const dictionaryNames = dictionaries instanceof Map ? [...dictionaries.keys()] : [...dictionaries];
        return /** @type {Promise<import('dictionary-database').TermEntry[]>} */ (
            this._offscreen.sendMessagePromise({action: 'findTermsBulkOffscreen', params: {termList, dictionaryNames, matchType}})
        );
    }

    /**
     * @param {Iterable<string>} dictionaryNames
     * @returns {Promise<void>}
     */
    async warmTermLookupCaches(dictionaryNames) {
        await this._offscreen.sendMessagePromise({action: 'warmTermLookupCachesOffscreen', params: {dictionaryNames: [...dictionaryNames]}});
    }

    /**
     * @returns {Promise<boolean>}
     */
    async purge() {
        this._isPrepared = false;
        const result = await this._offscreen.sendMessagePromise({action: 'databasePurgeOffscreen'});
        // Purge reopens the database before resolving, even when no files were
        // deleted. Do not let a later state RPC hide a completed destructive
        // operation or prevent its database-updated notification.
        this._isPrepared = true;
        return result === true;
    }

    /**
     * @param {import('dictionary-database').MediaRequest[]} targets
     * @returns {Promise<import('dictionary-database').Media[]>}
     */
    async getMedia(targets) {
        const serializedMedia = /** @type {import('dictionary-database').Media<string>[]} */ (await this._offscreen.sendMessagePromise({action: 'databaseGetMediaOffscreen', params: {targets}}));
        return serializedMedia.map((m) => ({...m, content: base64ToArrayBuffer(m.content)}));
    }

    /**
     * @param {MessagePort} port
     * @returns {Promise<void>}
     */
    async connectToDatabaseWorker(port) {
        await this._offscreen.sendMessageViaPort({action: 'connectToDatabaseWorker'}, [port]);
    }
}

export class TranslatorProxy {
    /**
     * @param {DictionaryRuntimeMessenger} offscreen
     */
    constructor(offscreen) {
        /** @type {DictionaryRuntimeMessenger} */
        this._offscreen = offscreen;
        /** @type {number} */
        this._lookupActivityGeneration = 0;
        /** @type {number} */
        this._clearedAtLookupGeneration = -1;
    }

    /**
     * @param {string} text
     * @param {import('translation').FindKanjiOptions} options
     * @returns {Promise<import('dictionary').KanjiDictionaryEntry[]>}
     */
    async findKanji(text, options) {
        ++this._lookupActivityGeneration;
        const enabledDictionaryMapList = [...options.enabledDictionaryMap];
        /** @type {import('offscreen').FindKanjiOptionsOffscreen} */
        const modifiedOptions = {
            ...options,
            enabledDictionaryMap: enabledDictionaryMapList,
        };
        return /** @type {Promise<import('dictionary').KanjiDictionaryEntry[]>} */ (this._offscreen.sendMessagePromise({action: 'findKanjiOffscreen', params: {text, options: modifiedOptions}}));
    }

    /**
     * @param {import('translator').FindTermsMode} mode
     * @param {string} text
     * @param {import('translation').FindTermsOptions} options
     * @param {number} [responseLimit]
     * @returns {Promise<import('translator').FindTermsResult>}
     */
    async findTerms(mode, text, options, responseLimit = void 0) {
        ++this._lookupActivityGeneration;
        return /** @type {Promise<import('translator').FindTermsResult>} */ (
            this._offscreen.sendMessageViaPort({action: 'findTermsStructuredOffscreen', params: {mode, text, options, ...(typeof responseLimit === 'number' ? {responseLimit} : {})}}, [])
        );
    }

    /**
     * @param {import('translator').TermReadingList} termReadingList
     * @param {string[]} dictionaries
     * @returns {Promise<import('translator').TermFrequencySimple[]>}
     */
    async getTermFrequencies(termReadingList, dictionaries) {
        ++this._lookupActivityGeneration;
        return /** @type {Promise<import('translator').TermFrequencySimple[]>} */ (this._offscreen.sendMessagePromise({action: 'getTermFrequenciesOffscreen', params: {termReadingList, dictionaries}}));
    }

    /** */
    async clearDatabaseCaches() {
        const generation = this._lookupActivityGeneration;
        if (
            this._clearedAtLookupGeneration === generation ||
            (generation === 0 && typeof this._offscreen.isFreshRuntimeSession === 'function' && this._offscreen.isFreshRuntimeSession())
        ) {
            return;
        }
        await this._offscreen.sendMessagePromise({action: 'clearDatabaseCachesOffscreen'});
        this._clearedAtLookupGeneration = Math.max(this._clearedAtLookupGeneration, generation);
    }
}

export class ClipboardReaderProxy {
    /**
     * @param {OffscreenProxy} offscreen
     */
    constructor(offscreen) {
        /** @type {?import('environment').Browser} */
        this._browser = null;
        /** @type {OffscreenProxy} */
        this._offscreen = offscreen;
    }

    /** @type {?import('environment').Browser} */
    get browser() { return this._browser; }
    set browser(value) {
        if (this._browser === value) { return; }
        this._browser = value;
        void this._offscreen.sendMessagePromise({action: 'clipboardSetBrowserOffscreen', params: {value}}).catch((error) => {
            log.error(error);
        });
    }

    /**
     * @param {boolean} useRichText
     * @returns {Promise<string>}
     */
    async getText(useRichText) {
        return await this._offscreen.sendMessagePromise({action: 'clipboardGetTextOffscreen', params: {useRichText}});
    }

    /**
     * @returns {Promise<?string>}
     */
    async getImage() {
        return await this._offscreen.sendMessagePromise({action: 'clipboardGetImageOffscreen'});
    }
}
