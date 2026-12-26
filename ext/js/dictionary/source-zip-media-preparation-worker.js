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

import {readDenseZipDirectory} from './dense-zip-directory.js';
import {createDenseZipFilenameDecoder} from './dense-zip-filenames.js';
import {getImageMediaTypeFromFileName} from '../media/media-util.js';
import {DictionarySourceIntegrityError} from './dictionary-source-integrity-error.js';
import {
    MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT,
    PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT,
    PARALLEL_SOURCE_ZIP_PATH_MEDIA_MIN_COUNT,
    preparePackedExternalSourceZipMedia,
    preparePackedSourceZipMediaIndex,
    preparePackedSourceZipMediaPathIndex,
    validatePackedSourceZipMediaSlice,
} from './source-zip-media-pack.js';
import {RawZipPayloadReader} from './term-bank-source-pipeline.js';
import {compileTermBankWasmModule, setTermBankWasmModule} from './term-bank-wasm-parser.js';

const PARALLEL_EXTERNAL_SOURCE_ZIP_MEDIA_MIN_COUNT = 4096;

self.addEventListener('message', (event) => { void handleMessage(event.data); }, {once: true});

/** @param {unknown} data */
async function handleMessage(data) {
    if (data !== null && typeof data === 'object' && Reflect.get(data, 'type') === 'validate-slice') {
        const rawRequest = /** @type {unknown} */ (Reflect.get(data, 'request'));
        const streamRanges = Reflect.get(data, 'streamRanges') === true;
        const wasmModule = /** @type {unknown} */ (Reflect.get(data, 'wasmModule'));
        if (wasmModule instanceof WebAssembly.Module) {
            try { setTermBankWasmModule(wasmModule); } catch (_) { /* ignore */ }
        }
        await handleValidateSlice(
            /** @type {import('./source-zip-media-pack.js').PackedSourceZipMediaSliceRequest} */ (rawRequest),
            streamRanges,
        );
        return;
    }
    if (data !== null && typeof data === 'object' && Reflect.get(data, 'type') === 'validate-slice-pool') {
        const port = /** @type {unknown} */ (Reflect.get(data, 'port'));
        const wasmModule = /** @type {unknown} */ (Reflect.get(data, 'wasmModule'));
        if (wasmModule instanceof WebAssembly.Module) {
            try { setTermBankWasmModule(wasmModule); } catch (_) { /* ignore */ }
        }
        if (port instanceof MessagePort) {
            handleValidateSlicePool(port);
        }
        return;
    }
    await prepare(data);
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
            payload.byteLength === buffer.byteLength
        ) {
            return payload;
        }
        return Uint8Array.from(payload);
    }
    return new Uint8Array(await payload.arrayBuffer());
}

/**
 * Handles reusable work-stealing media slice requests over a dedicated MessagePort
 * so the worker's top-level `{once: true}` message listener remains unchanged.
 * @param {MessagePort} port
 */
function handleValidateSlicePool(port) {
    port.addEventListener('message', (event) => {
        const data = /** @type {unknown} */ (event.data);
        if (data === null || typeof data !== 'object') { return; }
        const messageType = /** @type {unknown} */ (Reflect.get(data, 'type'));
        if (messageType === 'shutdown') {
            try { port.close(); } catch (_) { /* ignore */ }
            self.close();
            return;
        }
        if (messageType !== 'run-unit') { return; }
        const unitId = /** @type {unknown} */ (Reflect.get(data, 'unitId'));
        if (typeof unitId !== 'number' || !Number.isSafeInteger(unitId)) { return; }
        const rawRequest = /** @type {unknown} */ (Reflect.get(data, 'request'));
        const request = /** @type {import('./source-zip-media-pack.js').PackedSourceZipMediaSliceRequest} */ (rawRequest);
        const streamRanges = Reflect.get(data, 'streamRanges') === true;
        const collectPayload = Reflect.get(data, 'collectPayload') === true;
        void (async () => {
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
                            payload instanceof Uint8Array &&
                            payload.buffer instanceof ArrayBuffer &&
                            payload.byteOffset === 0 &&
                            payload.byteLength === payload.buffer.byteLength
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
                    for (const item of collectedRaw) {
                        const owned = await toOwnedTransferChunk(item);
                        if (owned.byteLength > 0 && owned.buffer instanceof ArrayBuffer && !transferSet.has(owned.buffer)) {
                            transferSet.add(owned.buffer);
                            payloadChunks.push(owned);
                        } else if (owned.byteLength > 0) {
                            const copy = Uint8Array.from(owned);
                            transferSet.add(copy.buffer);
                            payloadChunks.push(copy);
                        }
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
        })();
    });
    port.start?.();
    port.postMessage({type: 'pool-ready'});
}

/**
 * @param {import('./source-zip-media-pack.js').PackedSourceZipMediaSliceRequest} request
 * @param {boolean} streamRanges
 */
async function handleValidateSlice(request, streamRanges) {
    try {
        const onValidatedRange = streamRanges ?
            (/** @type {number} */ offset, /** @type {Blob|Uint8Array} */ payload, /** @type {number} */ expectedTotalBytes) => {
                if (
                    payload instanceof Uint8Array &&
                    payload.buffer instanceof ArrayBuffer &&
                    payload.byteOffset === 0 &&
                    payload.byteLength === payload.buffer.byteLength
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

/** @type {Promise<WebAssembly.Module|null>|null} */
let cachedHelperWasmModulePromise = null;

/** @returns {Promise<WebAssembly.Module|null>} */
function getHelperWasmModule() {
    cachedHelperWasmModulePromise ??= compileTermBankWasmModule().catch(() => null);
    return cachedHelperWasmModulePromise;
}

/**
 * Validates the second half of a large dense media archive on a nested module
 * worker so Blob reads and WASM DEFLATE+CRC32 verification overlap in parallel.
 * @param {import('./source-zip-media-pack.js').PackedSourceZipMediaSliceRequest} request
 * @param {import('./source-zip-media-pack.js').EmitValidatedMediaRange} [onValidatedRange]
 * @param {AbortSignal} [signal]
 * @returns {Promise<import('./source-zip-media-pack.js').PackedSourceZipMediaSliceResult|null>}
 */
function validateSliceInHelperWorker(request, onValidatedRange, signal) {
    if (signal?.aborted === true) { return Promise.resolve(null); }
    return getHelperWasmModule().then((wasmModule) => new Promise((resolve, reject) => {
        if (signal?.aborted === true) {
            resolve(null);
            return;
        }
        /** @type {Worker|null} */
        let helper = null;
        try {
            helper = new Worker(new URL('source-zip-media-preparation-worker.js', import.meta.url), {type: 'module'});
        } catch (_) {
            resolve(null);
            return;
        }
        const onAbort = () => {
            cleanup();
            resolve(null);
        };
        /** @param {MessageEvent<unknown>} event */
        const onMessage = (event) => {
            if (signal?.aborted === true) {
                cleanup();
                resolve(null);
                return;
            }
            const rawMessage = /** @type {unknown} */ (event.data);
            if (rawMessage !== null && typeof rawMessage === 'object') {
                const messageType = /** @type {unknown} */ (Reflect.get(rawMessage, 'type'));
                if (messageType === 'slice-range') {
                    if (typeof onValidatedRange === 'function') {
                        const offset = /** @type {unknown} */ (Reflect.get(rawMessage, 'offset'));
                        const bytes = /** @type {unknown} */ (Reflect.get(rawMessage, 'bytes'));
                        const blob = /** @type {unknown} */ (Reflect.get(rawMessage, 'blob'));
                        const expectedTotalBytes = /** @type {unknown} */ (Reflect.get(rawMessage, 'expectedTotalBytes'));
                        if (
                            typeof offset === 'number' &&
                            typeof expectedTotalBytes === 'number' &&
                            (bytes instanceof Uint8Array || blob instanceof Blob)
                        ) {
                            onValidatedRange(offset, bytes instanceof Uint8Array ? bytes : /** @type {Blob} */ (blob), expectedTotalBytes);
                        }
                    }
                    return;
                }
                cleanup();
                if (messageType === 'slice-error') {
                    const errorName = /** @type {unknown} */ (Reflect.get(rawMessage, 'name'));
                    const errorMessage = /** @type {unknown} */ (Reflect.get(rawMessage, 'message'));
                    if (errorName === 'DictionarySourceIntegrityError') {
                        reject(new DictionarySourceIntegrityError(typeof errorMessage === 'string' ? errorMessage : 'ZIP media slice integrity error'));
                    } else {
                        reject(new Error(typeof errorMessage === 'string' ? errorMessage : 'ZIP media slice validation failed'));
                    }
                    return;
                }
                if (messageType === 'slice-result') {
                    const value = /** @type {unknown} */ (Reflect.get(rawMessage, 'value'));
                    resolve(/** @type {import('./source-zip-media-pack.js').PackedSourceZipMediaSliceResult|null} */ (value));
                    return;
                }
            }
            cleanup();
            resolve(null);
        };
        const onError = () => {
            cleanup();
            resolve(null);
        };
        const cleanup = () => {
            signal?.removeEventListener('abort', onAbort);
            helper?.removeEventListener('message', onMessage);
            helper?.removeEventListener('error', onError);
            helper?.removeEventListener('messageerror', onError);
            helper?.terminate();
            helper = null;
        };
        signal?.addEventListener('abort', onAbort, {once: true});
        helper.addEventListener('message', onMessage);
        helper.addEventListener('error', onError, {once: true});
        helper.addEventListener('messageerror', onError, {once: true});
        try {
            helper.postMessage({
                type: 'validate-slice',
                request,
                streamRanges: typeof onValidatedRange === 'function',
                ...(wasmModule instanceof WebAssembly.Module ? {wasmModule} : {}),
            }, [
                request.offsets.buffer,
                request.compressedSizes.buffer,
                request.uncompressedSizes.buffer,
                request.compressionMethods.buffer,
                request.signatures.buffer,
                request.rawFilenamesData.buffer,
                request.rawFilenameOffsets.buffer,
                ...(request.blockIds instanceof Uint32Array ? [request.blockIds.buffer] : []),
            ]);
        } catch (_) {
            cleanup();
            resolve(null);
        }
    }));
}

/**
 * Creates a reusable nested helper worker session communicating over a
 * MessageChannel so work-stealing units avoid repeated worker startup overhead.
 * @param {AbortSignal} [signal]
 * @returns {import('./source-zip-media-pack.js').MediaHelperWorkerSession}
 */
function createHelperWorkerSession(signal) {
    /** @type {Worker|null} */
    let helper = null;
    /** @type {MessagePort|null} */
    let port = null;
    let disposed = signal?.aborted === true;
    let nextUnitId = 1;
    /** @type {Promise<MessagePort|null>|null} */
    let readyPromise = null;
    /** @type {((value: MessagePort|null) => void)|null} */
    let resolvePoolReady = null;
    /** @type {Map<number, {resolve: (value: {result: import('./source-zip-media-pack.js').PackedSourceZipMediaSliceResult|null, payloadChunks?: Uint8Array[]}) => void, reject: (error: Error) => void, onValidatedRange?: import('./source-zip-media-pack.js').EmitValidatedMediaRange}>} */
    const pending = new Map();

    const failAll = () => {
        if (resolvePoolReady !== null) {
            const resolve = resolvePoolReady;
            resolvePoolReady = null;
            resolve(null);
        }
        for (const entry of pending.values()) {
            entry.resolve({result: null});
        }
        pending.clear();
    };

    const dispose = () => {
        if (disposed) { return; }
        disposed = true;
        signal?.removeEventListener('abort', onAbort);
        if (port !== null) {
            try { port.postMessage({type: 'shutdown'}); } catch (_) { /* ignore */ }
            try { port.close(); } catch (_) { /* ignore */ }
            port = null;
        }
        if (helper !== null) {
            try { helper.terminate(); } catch (_) { /* ignore */ }
            helper = null;
        }
        failAll();
    };

    const onAbort = () => {
        dispose();
    };
    signal?.addEventListener('abort', onAbort, {once: true});

    const ensureReady = () => {
        if (disposed) { return Promise.resolve(null); }
        readyPromise ??= getHelperWasmModule().then((wasmModule) => {
            if (disposed || typeof MessageChannel !== 'function') { return null; }
            try {
                helper = new Worker(new URL('source-zip-media-preparation-worker.js', import.meta.url), {type: 'module'});
            } catch (_) {
                dispose();
                return null;
            }
            const channel = new MessageChannel();
            port = channel.port1;
            const onPortMessage = (/** @type {MessageEvent<unknown>} */ event) => {
                if (disposed) { return; }
                const rawMessage = /** @type {unknown} */ (event.data);
                if (rawMessage === null || typeof rawMessage !== 'object') { return; }
                const messageType = /** @type {unknown} */ (Reflect.get(rawMessage, 'type'));
                if (messageType === 'pool-ready') {
                    if (resolvePoolReady !== null) {
                        const resolve = resolvePoolReady;
                        resolvePoolReady = null;
                        resolve(port);
                    }
                    return;
                }
                const unitId = /** @type {unknown} */ (Reflect.get(rawMessage, 'unitId'));
                if (typeof unitId !== 'number') { return; }
                const entry = pending.get(unitId);
                if (typeof entry === 'undefined') { return; }
                if (messageType === 'unit-range') {
                    const cb = entry.onValidatedRange;
                    if (typeof cb === 'function') {
                        const offset = /** @type {unknown} */ (Reflect.get(rawMessage, 'offset'));
                        const bytes = /** @type {unknown} */ (Reflect.get(rawMessage, 'bytes'));
                        const blob = /** @type {unknown} */ (Reflect.get(rawMessage, 'blob'));
                        const expectedTotalBytes = /** @type {unknown} */ (Reflect.get(rawMessage, 'expectedTotalBytes'));
                        if (
                            typeof offset === 'number' &&
                            typeof expectedTotalBytes === 'number' &&
                            (bytes instanceof Uint8Array || blob instanceof Blob)
                        ) {
                            cb(offset, bytes instanceof Uint8Array ? bytes : /** @type {Blob} */ (blob), expectedTotalBytes);
                        }
                    }
                    return;
                }
                pending.delete(unitId);
                if (messageType === 'unit-error') {
                    const errorName = /** @type {unknown} */ (Reflect.get(rawMessage, 'name'));
                    const errorMessage = /** @type {unknown} */ (Reflect.get(rawMessage, 'message'));
                    if (errorName === 'DictionarySourceIntegrityError') {
                        entry.reject(new DictionarySourceIntegrityError(typeof errorMessage === 'string' ? errorMessage : 'ZIP media slice integrity error'));
                    } else {
                        entry.reject(new Error(typeof errorMessage === 'string' ? errorMessage : 'ZIP media slice validation failed'));
                    }
                    return;
                }
                if (messageType === 'unit-result') {
                    const rawValue = /** @type {unknown} */ (Reflect.get(rawMessage, 'value'));
                    const value = /** @type {import('./source-zip-media-pack.js').PackedSourceZipMediaSliceResult|null} */ (rawValue);
                    const rawChunks = /** @type {unknown} */ (Reflect.get(rawMessage, 'payloadChunks'));
                    const payloadChunks = Array.isArray(rawChunks) ? /** @type {Uint8Array[]} */ (rawChunks) : void 0;
                    entry.resolve(payloadChunks !== void 0 ? {result: value, payloadChunks} : {result: value});
                    return;
                }
                entry.resolve({result: null});
            };
            const onWorkerError = () => {
                dispose();
            };
            port.addEventListener('message', onPortMessage);
            port.start?.();
            helper.addEventListener('error', onWorkerError, {once: true});
            helper.addEventListener('messageerror', onWorkerError, {once: true});
            const poolReadyPromise = new Promise((resolve) => {
                resolvePoolReady = resolve;
            });
            try {
                helper.postMessage(
                    {
                        type: 'validate-slice-pool',
                        port: channel.port2,
                        ...(wasmModule instanceof WebAssembly.Module ? {wasmModule} : {}),
                    },
                    [channel.port2],
                );
            } catch (_) {
                dispose();
                return null;
            }
            return poolReadyPromise;
        });
        return readyPromise;
    };

    return {
        async ready() {
            return (await ensureReady()) !== null;
        },
        async runUnit(request, options = {}) {
            const activePort = await ensureReady();
            if (activePort === null || disposed) { return {result: null}; }
            const unitId = nextUnitId++;
            const collectPayload = options.collectPayload === true;
            const streamRanges = collectPayload || typeof options.onValidatedRange === 'function';
            return await new Promise((resolve, reject) => {
                pending.set(unitId, {resolve, reject, onValidatedRange: options.onValidatedRange});
                try {
                    activePort.postMessage(
                        {type: 'run-unit', unitId, request, streamRanges, collectPayload},
                        [
                            request.offsets.buffer,
                            request.compressedSizes.buffer,
                            request.uncompressedSizes.buffer,
                            request.compressionMethods.buffer,
                            request.signatures.buffer,
                            request.rawFilenamesData.buffer,
                            request.rawFilenameOffsets.buffer,
                            ...(request.blockIds instanceof Uint32Array ? [request.blockIds.buffer] : []),
                        ],
                    );
                } catch (_) {
                    pending.delete(unitId);
                    resolve({result: null});
                }
            });
        },
        dispose,
    };
}

const COMPACT_METADATA_WORDS = 6;

/**
 * Checks common ASCII image extensions case-insensitively without decoding a string.
 * @param {Uint8Array} filenames
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isCommonImageSuffixBytes(filenames, start, end) {
    const filenameLen = end - start;
    if (filenameLen < 5) { return false; }
    const last = filenames[end - 1] | 0x20;
    if (last === 0x67) { // g (.jpg, .png, .jpeg, .svg)
        const c4 = filenames[end - 4] | 0x20;
        if (c4 === 0x2e) {
            const c3 = filenames[end - 3] | 0x20;
            const c2 = filenames[end - 2] | 0x20;
            return (c3 === 0x6a && c2 === 0x70) || (c3 === 0x70 && c2 === 0x6e) || (c3 === 0x73 && c2 === 0x76);
        }
        return (
            filenameLen >= 6 &&
            filenames[end - 5] === 0x2e &&
            c4 === 0x6a &&
            (filenames[end - 3] | 0x20) === 0x70 &&
            (filenames[end - 2] | 0x20) === 0x65
        );
    }
    if (last === 0x70) { // p (.webp)
        return (
            filenameLen >= 6 &&
            filenames[end - 5] === 0x2e &&
            (filenames[end - 4] | 0x20) === 0x77 &&
            (filenames[end - 3] | 0x20) === 0x65 &&
            (filenames[end - 2] | 0x20) === 0x62
        );
    }
    if (last === 0x66) { // f (.gif, .avif)
        if (filenames[end - 4] === 0x2e) {
            return (filenames[end - 3] | 0x20) === 0x67 && (filenames[end - 2] | 0x20) === 0x69;
        }
        return (
            filenameLen >= 6 &&
            filenames[end - 5] === 0x2e &&
            (filenames[end - 4] | 0x20) === 0x61 &&
            (filenames[end - 3] | 0x20) === 0x76 &&
            (filenames[end - 2] | 0x20) === 0x69
        );
    }
    return false;
}

/**
 * Builds a flat zero-Entry TypedArray catalog of image entries from a validated
 * central directory snapshot transferred from the importer. Every local header,
 * filename, stream, and CRC32 is still validated directly against `archive`.
 * @param {unknown} rawDirectory
 * @returns {import('./source-zip-media-pack.js').CompactImageCatalog|null}
 */
function buildImageCatalogFromCompactDirectory(rawDirectory) {
    if (rawDirectory === null || typeof rawDirectory !== 'object') { return null; }
    const count = /** @type {unknown} */ (Reflect.get(rawDirectory, 'count'));
    const metadata = /** @type {unknown} */ (Reflect.get(rawDirectory, 'metadata'));
    const filenames = /** @type {unknown} */ (Reflect.get(rawDirectory, 'filenames'));
    if (
        typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0 ||
        !(metadata instanceof Uint32Array) || metadata.length !== count * COMPACT_METADATA_WORDS ||
        !(filenames instanceof Uint8Array)
    ) {
        return null;
    }
    const decodeFilename = createDenseZipFilenameDecoder(filenames);
    const keptRows = new Uint32Array(count);
    let imageCount = 0;
    let totalNameBytes = 0;
    for (let row = 0; row < count; ++row) {
        const base = row * COMPACT_METADATA_WORDS;
        const filenameStart = metadata[base + 5];
        const filenameEnd = row + 1 < count ? metadata[base + COMPACT_METADATA_WORDS + 5] : filenames.length;
        if (filenameEnd < filenameStart || filenameEnd > filenames.length) {
            return null;
        }
        const compressionMethod = metadata[base + 3];
        if (compressionMethod !== 0 && compressionMethod !== 8) {
            return null;
        }
        const filenameLen = filenameEnd - filenameStart;
        const isCommon = isCommonImageSuffixBytes(filenames, filenameStart, filenameEnd);
        if (
            !isCommon &&
            filenameLen > 5 &&
            filenames[filenameEnd - 5] === 0x2e &&
            filenames[filenameEnd - 4] === 0x6a &&
            filenames[filenameEnd - 3] === 0x73 &&
            filenames[filenameEnd - 2] === 0x6f &&
            filenames[filenameEnd - 1] === 0x6e
        ) {
            continue;
        }
        if (!isCommon && getImageMediaTypeFromFileName(decodeFilename(filenameStart, filenameEnd)) === null) {
            continue;
        }
        keptRows[imageCount++] = row;
        totalNameBytes += filenameLen;
    }
    const offsets = new Float64Array(imageCount);
    const compressedSizes = new Uint32Array(imageCount);
    const uncompressedSizes = new Uint32Array(imageCount);
    const compressionMethods = new Uint8Array(imageCount);
    const signatures = new Uint32Array(imageCount);
    const rawFilenameOffsets = new Uint32Array(imageCount + 1);
    const rawFilenamesData = new Uint8Array(totalNameBytes);
    let nameCursor = 0;
    for (let i = 0; i < imageCount; ++i) {
        const row = keptRows[i];
        const base = row * COMPACT_METADATA_WORDS;
        const filenameStart = metadata[base + 5];
        const filenameEnd = row + 1 < count ? metadata[base + COMPACT_METADATA_WORDS + 5] : filenames.length;
        const filenameLen = filenameEnd - filenameStart;
        offsets[i] = metadata[base];
        compressedSizes[i] = metadata[base + 1];
        uncompressedSizes[i] = metadata[base + 2];
        compressionMethods[i] = metadata[base + 3];
        signatures[i] = metadata[base + 4] >>> 0;
        rawFilenameOffsets[i] = nameCursor;
        rawFilenamesData.set(filenames.subarray(filenameStart, filenameEnd), nameCursor);
        nameCursor += filenameLen;
    }
    rawFilenameOffsets[imageCount] = nameCursor;
    const decodePackedFilename = createDenseZipFilenameDecoder(rawFilenamesData);
    return {
        kind: 'compact-image-catalog',
        count: imageCount,
        offsets,
        compressedSizes,
        uncompressedSizes,
        compressionMethods,
        signatures,
        rawFilenamesData,
        rawFilenameOffsets,
        getFilename: (index) => decodePackedFilename(rawFilenameOffsets[index], rawFilenameOffsets[index + 1]),
    };
}

/**
 * Materializes Entry[] only for the legacy external-media fallback path.
 * @param {import('./source-zip-media-pack.js').CompactImageCatalog} catalog
 * @returns {import('@zip.js/zip.js').Entry[]}
 */
function materializeEntriesFromCatalog(catalog) {
    /** @type {import('@zip.js/zip.js').Entry[]} */
    const entries = new Array(catalog.count);
    for (let i = 0; i < catalog.count; ++i) {
        entries[i] = /** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ ({
            filename: catalog.getFilename(i),
            rawFilename: catalog.rawFilenamesData.subarray(catalog.rawFilenameOffsets[i], catalog.rawFilenameOffsets[i + 1]),
            offset: catalog.offsets[i],
            compressedSize: catalog.compressedSizes[i],
            uncompressedSize: catalog.uncompressedSizes[i],
            compressionMethod: catalog.compressionMethods[i],
            signature: catalog.signatures[i],
            encrypted: false,
            directory: false,
        }));
    }
    return entries;
}

/** @param {unknown} payload */
async function prepare(payload) {
    /** @type {MessagePort|null} */
    let boostPort = null;
    try {
        const payloadObject = !(payload instanceof Blob) && payload !== null && typeof payload === 'object' ? payload : null;
        /** @type {unknown} */
        const archive = payload instanceof Blob ?
            payload :
            (payloadObject !== null ? /** @type {unknown} */ (Reflect.get(payloadObject, 'archive')) : null);
        if (!(archive instanceof Blob)) { throw new TypeError('Missing source ZIP'); }
        /** @type {unknown} */
        const compactDirectory = payloadObject !== null ?
            /** @type {unknown} */ (Reflect.get(payloadObject, 'compactDirectory')) :
            null;
        const allowExternalMedia = payloadObject !== null && Reflect.get(payloadObject, 'allowExternalMedia') === true;
        const allowGenerationMedia = !(payloadObject !== null && Reflect.get(payloadObject, 'allowGenerationMedia') === false);
        const allowPathGenerationMedia = (
            allowGenerationMedia &&
            payloadObject !== null &&
            (Reflect.get(payloadObject, 'allowPathGenerationMedia') === true || allowExternalMedia)
        );
        /** @type {unknown} */
        const rawBoostPort = payloadObject !== null ? Reflect.get(payloadObject, 'boostPort') : null;
        let boosted = false;
        /** @type {Set<() => void>} */
        const boostListeners = new Set();
        if (rawBoostPort instanceof MessagePort) {
            boostPort = rawBoostPort;
            boostPort.addEventListener('message', (event) => {
                const msg = /** @type {unknown} */ (event.data);
                if (msg !== null && typeof msg === 'object' && Reflect.get(msg, 'type') === 'boost' && !boosted) {
                    boosted = true;
                    for (const listener of boostListeners) {
                        if (typeof listener === 'function') { listener(); }
                    }
                    boostListeners.clear();
                }
            });
            boostPort.start?.();
        }
        /** @type {unknown} */
        const suppliedWasmModule = payloadObject !== null ? Reflect.get(payloadObject, 'wasmModule') : null;
        if (suppliedWasmModule instanceof WebAssembly.Module) {
            setTermBankWasmModule(suppliedWasmModule);
            cachedHelperWasmModulePromise = Promise.resolve(suppliedWasmModule);
        }
        const imageCatalog = buildImageCatalogFromCompactDirectory(compactDirectory);
        /** @type {import('@zip.js/zip.js').Entry[]|null} */
        let imageEntries = null;
        if (imageCatalog === null) {
            const entries = await readDenseZipDirectory(archive);
            if (entries === null) {
                self.postMessage({type: 'result', value: null});
                return;
            }
            /* eslint-disable @stylistic/semi */
            imageEntries = /** @type {import('@zip.js/zip.js').Entry[]} */ (
                /** @type {unknown} */ (entries.filter(({filename}) => getImageMediaTypeFromFileName(filename) !== null))
            )
            /* eslint-enable @stylistic/semi */
        }
        const imageCount = imageCatalog !== null ? imageCatalog.count : /** @type {import('@zip.js/zip.js').Entry[]} */ (imageEntries).length;
        /** @type {import('./source-zip-media-pack.js').CompactImageCatalog|import('@zip.js/zip.js').Entry[]} */
        const imageSources = imageCatalog ?? /** @type {import('@zip.js/zip.js').Entry[]} */ (imageEntries);
        /* eslint-disable @stylistic/semi */
        const hardwareConcurrency = globalThis.navigator?.hardwareConcurrency ?? 0
        const canSplitValidation = (
            hardwareConcurrency >= 4 &&
            imageCount >= PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT &&
            typeof Worker === 'function'
        )
        const parallelSliceCount = hardwareConcurrency >= 12 ? 6 : (hardwareConcurrency >= 8 ? 4 : 2)
        let boostedWorkerCount = 2
        if (hardwareConcurrency >= 12) {
            boostedWorkerCount = 8
        } else if (hardwareConcurrency >= 8) {
            boostedWorkerCount = 6
        } else if (hardwareConcurrency >= 4) {
            boostedWorkerCount = 4
        }
        /** @type {import('./source-zip-media-pack.js').MediaParallelScalingOptions} */
        const parallelScaling = {
            maxWorkerCount: boostedWorkerCount,
            isBoosted: () => boosted,
            onBoost: (listener) => {
                if (boosted) {
                    if (typeof listener === 'function') { listener() }
                    return () => {}
                }
                boostListeners.add(listener)
                return () => { boostListeners.delete(listener) }
            },
            createWorkerSession: createHelperWorkerSession,
        }
        const rawReader = new RawZipPayloadReader(archive)
        /**
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
         * @param {number} offset
         * @param {Blob|Uint8Array} rangeData
         * @param {number} [expectedTotalBytes]
         */
        const emitPayloadRange = (geometry, offset, rangeData, expectedTotalBytes) => {
            if (
                rangeData instanceof Uint8Array &&
                rangeData.buffer instanceof ArrayBuffer &&
                rangeData.byteOffset === 0 &&
                rangeData.byteLength === rangeData.buffer.byteLength
            ) {
                self.postMessage(
                    {type: 'payload-range', geometry, offset, bytes: rangeData, ...(typeof expectedTotalBytes === 'number' ? {expectedTotalBytes} : {})},
                    [rangeData.buffer],
                )
            } else {
                const blob = rangeData instanceof Blob ? rangeData : new Blob([new Uint8Array(rangeData)])
                self.postMessage({type: 'payload-range', geometry, offset, blob, ...(typeof expectedTotalBytes === 'number' ? {expectedTotalBytes} : {})})
            }
        }
        let emittedV2Range = false
        /**
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
         * @param {number} offset
         * @param {Blob|Uint8Array} rangeData
         * @param {number} [expectedTotalBytes]
         */
        const emitV2PayloadRange = (geometry, offset, rangeData, expectedTotalBytes) => {
            emittedV2Range = true
            emitPayloadRange(geometry, offset, rangeData, expectedTotalBytes)
        }
        let packed = allowGenerationMedia ?
            await preparePackedSourceZipMediaIndex(
                archive,
                imageSources,
                rawReader,
                () => {},
                emitV2PayloadRange,
                canSplitValidation ? validateSliceInHelperWorker : void 0,
                true,
                parallelSliceCount,
                canSplitValidation ? parallelScaling : void 0,
            ) :
            null
        if (packed === null && allowPathGenerationMedia && imageCount >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT) {
            const canSplitPathValidation = (
                hardwareConcurrency >= 4 &&
                imageCount >= PARALLEL_SOURCE_ZIP_PATH_MEDIA_MIN_COUNT &&
                typeof Worker === 'function'
            )
            packed = await preparePackedSourceZipMediaPathIndex(
                archive,
                imageSources,
                rawReader,
                () => {},
                emittedV2Range ? void 0 : emitPayloadRange,
                canSplitPathValidation ? validateSliceInHelperWorker : void 0,
                true,
                parallelSliceCount,
                canSplitPathValidation ? parallelScaling : void 0,
            )
        }
        /* eslint-enable @stylistic/semi */
        if (packed === null) {
            if (allowExternalMedia && imageCount >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT) {
                const externalEntries = imageEntries ?? (imageCatalog !== null ? materializeEntriesFromCatalog(imageCatalog) : []);
                const canSplitExternal = (
                    hardwareConcurrency >= 4 &&
                    externalEntries.length >= PARALLEL_EXTERNAL_SOURCE_ZIP_MEDIA_MIN_COUNT &&
                    typeof Worker === 'function'
                );
                const externalPacked = await preparePackedExternalSourceZipMedia(
                    archive,
                    externalEntries,
                    () => {},
                    canSplitExternal ? validateSliceInHelperWorker : void 0,
                    parallelSliceCount,
                );
                if (externalPacked !== null) {
                    const {
                        blob,
                        filenames,
                        packedOffsets,
                        packedLengths,
                        uncompressedLengths,
                        compressionMethods,
                        ...metrics
                    } = externalPacked;
                    self.postMessage(
                        {
                            type: 'external-result',
                            value: {
                                blob,
                                filenames,
                                packedOffsets,
                                packedLengths,
                                uncompressedLengths,
                                compressionMethods,
                                metrics,
                            },
                        },
                        [
                            packedOffsets.buffer,
                            packedLengths.buffer,
                            uncompressedLengths.buffer,
                            compressionMethods.buffer,
                        ],
                    );
                    return;
                }
            }
            self.postMessage({type: 'result', value: null});
            return;
        }
        // eslint-disable-next-line @stylistic/semi
        const {blob, plan, ...metrics} = packed
        self.postMessage({type: 'result', value: {blob, plan, metrics}}, [plan.index.buffer]);
    } catch (_) {
        // A malformed or unreferenced image declines speculative preparation.
        // The importer can still resolve the actually referenced entries.
        self.postMessage({type: 'result', value: null});
    } finally {
        if (boostPort !== null) {
            try { boostPort.close(); } catch (_) { /* ignore */ }
            boostPort = null;
        }
    }
}
