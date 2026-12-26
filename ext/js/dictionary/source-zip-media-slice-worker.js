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

import {validatePackedSourceZipMediaSlice} from './source-zip-media-slice-validator.js';
import {preinstantiateMediaWasm, setMediaWasmModule} from './zip-media-wasm-validator.js';

self.addEventListener('message', (event) => { void handleMessage(event.data); }, {once: true});

/** @param {unknown} data */
async function handleMessage(data) {
    if (data === null || typeof data !== 'object') { return; }
    const messageType = /** @type {unknown} */ (Reflect.get(data, 'type'));
    const wasmModule = /** @type {unknown} */ (Reflect.get(data, 'wasmModule'));
    if (wasmModule instanceof WebAssembly.Module) {
        try {
            setMediaWasmModule(wasmModule);
            preinstantiateMediaWasm();
        } catch (_) { /* ignore */ }
    }
    if (messageType === 'validate-slice') {
        const rawRequest = /** @type {unknown} */ (Reflect.get(data, 'request'));
        const streamRanges = Reflect.get(data, 'streamRanges') === true;
        await handleValidateSlice(
            /** @type {import('./source-zip-media-slice-validator.js').PackedSourceZipMediaSliceRequest} */ (rawRequest),
            streamRanges,
        );
        return;
    }
    if (messageType === 'validate-slice-pool') {
        const port = /** @type {unknown} */ (Reflect.get(data, 'port'));
        if (port instanceof MessagePort) {
            handleValidateSlicePool(port);
        }
    }
}

/**
 * Converts a validated media range payload into an independently owned
 * transferable Uint8Array buffer for single-message worker return.
 * @param {Blob|Uint8Array} payload
 * @returns {Promise<Uint8Array>}
 */
async function toOwnedTransferChunk(payload) {
    if (payload instanceof Uint8Array) {
        const buffer = payload.buffer;
        if (
            buffer instanceof ArrayBuffer &&
            Reflect.get(buffer, 'resizable') !== true &&
            payload.byteOffset === 0 &&
            payload.byteLength <= buffer.byteLength
        ) {
            return payload;
        }
        return Uint8Array.from(payload);
    }
    return new Uint8Array(await payload.arrayBuffer());
}

/**
 * Handles reusable work-stealing media slice requests over a dedicated MessagePort
 * so helper workers avoid repeated startup overhead and stay minimal.
 * @param {MessagePort} port
 */
function handleValidateSlicePool(port) {
    /** @type {MessagePort|null} */
    let directSubPort = null;
    let directPayloadOffset = 0;
    let directMaxDataBytes = 0;
    let directAppendMode = false;
    let nextAppendRequestId = 1;
    /** @type {Map<number, {resolve: (value: {offset: number, byteLength: number}) => void, reject: (error: Error) => void}>} */
    const pendingAppends = new Map();
    let shuttingDown = false;
    let unitQueue = Promise.resolve();
    const rejectPendingAppends = (/** @type {string} */ message) => {
        if (pendingAppends.size === 0) { return; }
        const error = new Error(message);
        const waiters = [...pendingAppends.values()];
        pendingAppends.clear();
        for (const waiter of waiters) {
            waiter.reject(error);
        }
    };
    const closeDirectSubPort = () => {
        if (directSubPort === null) { return; }
        const target = directSubPort;
        directSubPort = null;
        directAppendMode = false;
        rejectPendingAppends('Direct media sub-port closed');
        try { target.onmessage = null; } catch (_) { /* ignore */ }
        try { target.postMessage({type: 'direct-sub-port-end'}); } catch (_) { /* ignore */ }
        try { target.close(); } catch (_) { /* ignore */ }
    };
    port.addEventListener('message', (event) => {
        const data = /** @type {unknown} */ (event.data);
        if (data === null || typeof data !== 'object') { return; }
        const messageType = /** @type {unknown} */ (Reflect.get(data, 'type'));
        if (messageType === 'shutdown') {
            shuttingDown = true;
            closeDirectSubPort();
            try { port.close(); } catch (_) { /* ignore */ }
            self.close();
            return;
        }
        if (messageType === 'set-direct-write-port') {
            const subPort = /** @type {unknown} */ (Reflect.get(data, 'port'));
            const payloadOffset = /** @type {unknown} */ (Reflect.get(data, 'payloadOffset'));
            const maxDataBytes = /** @type {unknown} */ (Reflect.get(data, 'maxDataBytes'));
            const appendMode = Reflect.get(data, 'appendMode') === true;
            if (
                subPort instanceof MessagePort &&
                directSubPort === null &&
                typeof payloadOffset === 'number' && Number.isSafeInteger(payloadOffset) && payloadOffset >= 0 &&
                typeof maxDataBytes === 'number' && Number.isSafeInteger(maxDataBytes) && maxDataBytes > 0
            ) {
                directSubPort = subPort;
                directPayloadOffset = payloadOffset;
                directMaxDataBytes = maxDataBytes;
                directAppendMode = appendMode;
                if (appendMode) {
                    subPort.onmessage = (ackEvent) => {
                        const msg = /** @type {unknown} */ (ackEvent.data);
                        if (msg === null || typeof msg !== 'object') { return; }
                        const ackType = /** @type {unknown} */ (Reflect.get(msg, 'type'));
                        const reqId = /** @type {unknown} */ (Reflect.get(msg, 'requestId'));
                        if (typeof reqId !== 'number') { return; }
                        const waiter = pendingAppends.get(reqId);
                        if (typeof waiter === 'undefined') { return; }
                        pendingAppends.delete(reqId);
                        if (ackType === 'appendChunks-ack') {
                            const offset = /** @type {unknown} */ (Reflect.get(msg, 'offset'));
                            const byteLength = /** @type {unknown} */ (Reflect.get(msg, 'byteLength'));
                            if (typeof offset === 'number' && typeof byteLength === 'number') {
                                waiter.resolve({offset, byteLength});
                                return;
                            }
                        }
                        const errMsg = /** @type {unknown} */ (Reflect.get(msg, 'error'));
                        waiter.reject(new Error(typeof errMsg === 'string' ? errMsg : 'Direct media append failed'));
                    };
                    subPort.start?.();
                }
            } else if (subPort instanceof MessagePort) {
                try { subPort.postMessage({type: 'direct-sub-port-end'}); } catch (_) { /* ignore */ }
                try { subPort.close(); } catch (_) { /* ignore */ }
            }
            return;
        }
        if (messageType !== 'run-unit') { return; }
        const unitId = /** @type {unknown} */ (Reflect.get(data, 'unitId'));
        if (typeof unitId !== 'number' || !Number.isSafeInteger(unitId)) { return; }
        const rawRequest = /** @type {unknown} */ (Reflect.get(data, 'request'));
        const request = /** @type {import('./source-zip-media-slice-validator.js').PackedSourceZipMediaSliceRequest} */ (rawRequest);
        const streamRanges = Reflect.get(data, 'streamRanges') === true;
        const collectPayload = Reflect.get(data, 'collectPayload') === true;
        const allowDirectSubPort = Reflect.get(data, 'allowDirectSubPort') === true;
        const runQueuedUnit = async () => {
            if (shuttingDown) { return; }
            try {
                /** @type {Array<Blob|Uint8Array>} */
                const collectedRaw = [];
                const onValidatedRange = streamRanges ?
                    (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ payload, /** @type {number} */ expectedTotalBytes) => {
                        if (collectPayload) {
                            collectedRaw.push(payload);
                            return;
                        }
                        if (
                            allowDirectSubPort &&
                            directSubPort !== null &&
                            payload instanceof Uint8Array &&
                            payload.buffer instanceof ArrayBuffer &&
                            Reflect.get(payload.buffer, 'resizable') !== true &&
                            payload.byteOffset === 0 &&
                            payload.byteLength > 0 &&
                            payload.byteLength <= payload.buffer.byteLength &&
                            offset + payload.byteLength <= directMaxDataBytes
                        ) {
                            const size = payload.byteLength;
                            const minSize = (
                                typeof expectedTotalBytes === 'number' &&
                                Number.isSafeInteger(expectedTotalBytes) &&
                                expectedTotalBytes > 0 &&
                                expectedTotalBytes <= directMaxDataBytes
                            ) ?
                                (directPayloadOffset + expectedTotalBytes) :
                                0;
                            directSubPort.postMessage(
                                {type: 'writeAt', offset: directPayloadOffset + offset, chunk: payload, minSize},
                                [payload.buffer],
                            );
                            port.postMessage({type: 'unit-range-direct', unitId, offset, size, expectedTotalBytes});
                            return;
                        }
                        if (
                            payload instanceof Uint8Array &&
                            payload.buffer instanceof ArrayBuffer &&
                            Reflect.get(payload.buffer, 'resizable') !== true &&
                            payload.byteOffset === 0 &&
                            payload.byteLength > 0 &&
                            payload.byteLength <= payload.buffer.byteLength
                        ) {
                            port.postMessage({type: 'unit-range', unitId, offset, bytes: payload, expectedTotalBytes}, [payload.buffer]);
                        } else {
                            const blob = payload instanceof Blob ? payload : new Blob([new Uint8Array(payload)]);
                            port.postMessage({type: 'unit-range', unitId, offset, blob, expectedTotalBytes});
                        }
                    } :
                    void 0;
                const result = await validatePackedSourceZipMediaSlice(request, void 0, onValidatedRange);
                if (result === null) {
                    port.postMessage({type: 'unit-result', unitId, value: null});
                    return;
                }
                /** @type {Set<ArrayBuffer>} */
                const transferSet = new Set([
                    result.packedOffsets.buffer,
                    result.packedLengths.buffer,
                    result.uncompressedLengths.buffer,
                    result.compressionMethods.buffer,
                    result.signatures.buffer,
                ]);
                if (result.webpModes instanceof Uint8Array) {
                    transferSet.add(result.webpModes.buffer);
                }
                if (result.blockTemplateIds instanceof Uint32Array) {
                    transferSet.add(result.blockTemplateIds.buffer);
                }
                if (result.blockTemplates instanceof Uint8Array) {
                    transferSet.add(result.blockTemplates.buffer);
                }
                if (collectPayload) {
                    /** @type {Uint8Array[]} */
                    const payloadChunks = [];
                    /** @type {Set<ArrayBuffer>} */
                    const payloadBuffers = new Set();
                    let totalBytes = 0;
                    const useDirectAppend = allowDirectSubPort && directAppendMode && directSubPort !== null;
                    for (const item of collectedRaw) {
                        const owned = await toOwnedTransferChunk(item);
                        if (owned.byteLength <= 0) { continue; }
                        if (owned.buffer instanceof ArrayBuffer && !transferSet.has(owned.buffer) && !payloadBuffers.has(owned.buffer)) {
                            payloadBuffers.add(owned.buffer);
                            payloadChunks.push(owned);
                        } else {
                            const copy = Uint8Array.from(owned);
                            payloadBuffers.add(copy.buffer);
                            payloadChunks.push(copy);
                        }
                        totalBytes += owned.byteLength;
                    }
                    if (useDirectAppend && directSubPort !== null) {
                        if (totalBytes === 0) {
                            port.postMessage({type: 'unit-result', unitId, value: result, directBaseOffset: 0, directByteLength: 0}, [...transferSet]);
                            return;
                        }
                        const requestId = nextAppendRequestId++;
                        const activeSubPort = directSubPort;
                        const appendPromise = /** @type {Promise<{offset: number, byteLength: number}>} */ (new Promise((resolve, reject) => {
                            pendingAppends.set(requestId, {resolve, reject});
                            try {
                                activeSubPort.postMessage({type: 'appendChunks', requestId, chunks: payloadChunks}, [...payloadBuffers]);
                            } catch (error) {
                                pendingAppends.delete(requestId);
                                reject(error instanceof Error ? error : new Error(String(error)));
                            }
                        }));
                        const transfers = [...transferSet];
                        void appendPromise.then(
                            (appendResult) => {
                                port.postMessage({type: 'unit-range-direct', unitId, offset: appendResult.offset, size: appendResult.byteLength});
                                port.postMessage({
                                    type: 'unit-result',
                                    unitId,
                                    value: result,
                                    directBaseOffset: appendResult.offset,
                                    directByteLength: appendResult.byteLength,
                                }, transfers);
                            },
                            (/** @type {unknown} */ error) => {
                                port.postMessage({
                                    type: 'unit-error',
                                    unitId,
                                    name: error instanceof Error ? error.name : 'Error',
                                    message: error instanceof Error ? error.message : String(error),
                                });
                            },
                        );
                        return;
                    }
                    for (const buffer of payloadBuffers) {
                        transferSet.add(buffer);
                    }
                    port.postMessage({type: 'unit-result', unitId, value: result, payloadChunks}, [...transferSet]);
                    return;
                }
                port.postMessage({type: 'unit-result', unitId, value: result}, [...transferSet]);
            } catch (error) {
                port.postMessage({
                    type: 'unit-error',
                    unitId,
                    name: error instanceof Error ? error.name : 'Error',
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        };
        unitQueue = unitQueue.then(runQueuedUnit, runQueuedUnit);
    });
    port.start?.();
    port.postMessage({type: 'pool-ready'});
}

/**
 * @param {import('./source-zip-media-slice-validator.js').PackedSourceZipMediaSliceRequest} request
 * @param {boolean} streamRanges
 */
async function handleValidateSlice(request, streamRanges) {
    try {
        const onValidatedRange = streamRanges ?
            (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ payload, /** @type {number} */ expectedTotalBytes) => {
                if (
                    payload instanceof Uint8Array &&
                    payload.buffer instanceof ArrayBuffer &&
                    Reflect.get(payload.buffer, 'resizable') !== true &&
                    payload.byteOffset === 0 &&
                    payload.byteLength > 0 &&
                    payload.byteLength <= payload.buffer.byteLength
                ) {
                    self.postMessage({type: 'slice-range', offset, bytes: payload, expectedTotalBytes}, [payload.buffer]);
                } else {
                    const blob = payload instanceof Blob ? payload : new Blob([new Uint8Array(payload)]);
                    self.postMessage({type: 'slice-range', offset, blob, expectedTotalBytes});
                }
            } :
            void 0;
        const result = await validatePackedSourceZipMediaSlice(request, void 0, onValidatedRange);
        if (result === null) {
            self.postMessage({type: 'slice-result', value: null});
            return;
        }
        self.postMessage({type: 'slice-result', value: result}, [
            result.packedOffsets.buffer,
            result.packedLengths.buffer,
            result.uncompressedLengths.buffer,
            result.compressionMethods.buffer,
            result.signatures.buffer,
            ...(result.webpModes instanceof Uint8Array ? [result.webpModes.buffer] : []),
            ...(result.blockTemplateIds instanceof Uint32Array ? [result.blockTemplateIds.buffer] : []),
            ...(result.blockTemplates instanceof Uint8Array ? [result.blockTemplates.buffer] : []),
        ]);
    } catch (error) {
        self.postMessage({
            type: 'slice-error',
            name: error instanceof Error ? error.name : 'Error',
            message: error instanceof Error ? error.message : String(error),
        });
    }
}
