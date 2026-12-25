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

import {ExtensionError} from '../core/extension-error.js';

const responseChannelFailureFallbackDelayMs = 250;

/**
 * Relays streamed dictionary import messages from a dedicated worker
 * MessageChannel to a caller-supplied response MessagePort, handling clone
 * errors, same-port end sentinels, and post-settlement failure fallbacks.
 * @param {MessagePort} responsePort
 * @param {{onTerminal?: () => void}} [options]
 * @returns {{
 *   workerPort: MessagePort,
 *   onWorkerSettled: (settledError?: unknown) => void,
 *   reportWorkerError: (error: unknown) => void,
 *   reportFatalError: (error: Error) => void,
 *   abortBeforeAdmit: () => void,
 *   isSettled: () => boolean,
 * }}
 */
export function createImportResponsePortRelay(responsePort, options = {}) {
    const workerChannel = new MessageChannel();
    let settled = false;
    let workerInvocationSettled = false;
    let responseDeliveryFailed = false;
    /** @type {ReturnType<typeof globalThis.setTimeout>|null} */
    let channelFailureTimerId = null;

    const clearFailureTimer = () => {
        if (channelFailureTimerId !== null) {
            globalThis.clearTimeout(channelFailureTimerId);
            channelFailureTimerId = null;
        }
    };

    const closePorts = () => {
        clearFailureTimer();
        try { workerChannel.port1.close(); } catch { /* NOP */ }
        try { workerChannel.port2.close(); } catch { /* NOP */ }
        try { responsePort.close(); } catch { /* NOP */ }
    };

    const finishTerminal = () => {
        settled = true;
        options.onTerminal?.();
        closePorts();
    };

    /**
     * @param {unknown} message
     * @param {boolean} terminal
     */
    const postResponse = (message, terminal) => {
        if (settled) { return; }
        try {
            responsePort.postMessage(message);
        } catch (error) {
            const isCloneError = typeof error === 'object' && error !== null && 'name' in error && error.name === 'DataCloneError';
            if (!terminal && isCloneError) {
                return;
            }
            if (terminal) {
                try {
                    responsePort.postMessage({
                        type: 'error',
                        error: {
                            name: 'DictionaryImportTransportError',
                            message: error instanceof Error ? error.message : 'Failed to deliver dictionary import terminal response',
                            stack: '',
                        },
                    });
                } catch {
                    // Response port may already be closed.
                }
            }
            finishTerminal();
            return;
        }
        if (terminal) {
            finishTerminal();
        }
    };

    /** @param {Error} error */
    const reportFatalError = (error) => {
        const transportError = new Error(error.message);
        transportError.name = 'DictionaryImportTransportError';
        postResponse({type: 'error', error: ExtensionError.serialize(transportError)}, true);
    };

    const postResponseChannelFailure = () => {
        const transportError = new Error('Dictionary worker import response channel failed');
        transportError.name = 'DictionaryImportTransportError';
        postResponse({type: 'error', error: ExtensionError.serialize(transportError)}, true);
    };

    const scheduleChannelFailureFallback = () => {
        if (!settled && responseDeliveryFailed && channelFailureTimerId === null) {
            channelFailureTimerId = globalThis.setTimeout(() => {
                channelFailureTimerId = null;
                if (!settled && responseDeliveryFailed) { postResponseChannelFailure(); }
            }, responseChannelFailureFallbackDelayMs);
        }
    };

    workerChannel.port1.onmessage = (event) => {
        /** @type {unknown} */
        const message = event.data;
        /** @type {unknown} */
        let type = null;
        if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
            type = Reflect.get(message, 'type');
        }
        if (type === 'end') {
            if (!settled) {
                postResponseChannelFailure();
            }
            return;
        }
        postResponse(message, type === 'complete' || type === 'error');
    };

    workerChannel.port1.onmessageerror = () => {
        // A failed packet does not end mutation ownership. Keep observing
        // later terminal messages; only report transport failure once the
        // same-port end sentinel arrives or the fallback timer fires after settlement.
        responseDeliveryFailed = true;
        if (workerInvocationSettled) { scheduleChannelFailureFallback(); }
    };

    /** @param {unknown} error */
    const reportWorkerError = (error) => {
        workerInvocationSettled = true;
        if (settled) { return; }
        if (error instanceof Error && error.name === 'DictionaryWorkerTransportError') {
            reportFatalError(error);
        } else {
            postResponse({type: 'error', error: ExtensionError.serialize(error)}, true);
        }
    };

    /** @param {unknown} [settledError] */
    const onWorkerSettled = (settledError) => {
        workerInvocationSettled = true;
        if (settled) { return; }
        if (typeof settledError !== 'undefined') {
            reportWorkerError(settledError);
            return;
        }
        scheduleChannelFailureFallback();
    };

    const abortBeforeAdmit = () => {
        settled = true;
        clearFailureTimer();
        try { workerChannel.port1.close(); } catch { /* NOP */ }
        try { workerChannel.port2.close(); } catch { /* NOP */ }
    };

    return {
        workerPort: workerChannel.port2,
        onWorkerSettled,
        reportWorkerError,
        reportFatalError,
        abortBeforeAdmit,
        isSettled: () => settled,
    };
}
