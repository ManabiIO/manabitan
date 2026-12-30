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
} from './source-zip-media-pack.js';
import {RawZipPayloadReader} from './term-bank-source-pipeline.js';
import {compileMediaWasmModule, setMediaWasmModule} from './zip-media-wasm-validator.js';

const PARALLEL_EXTERNAL_SOURCE_ZIP_MEDIA_MIN_COUNT = 4096;

self.addEventListener('message', (event) => { void handleMessage(event.data); }, {once: true});

/** @param {unknown} data */
async function handleMessage(data) {
    await prepare(data);
}

/** @type {Promise<WebAssembly.Module|null>|null} */
let cachedHelperWasmModulePromise = null;

/** @returns {Promise<WebAssembly.Module|null>} */
function getHelperWasmModule() {
    cachedHelperWasmModulePromise ??= compileMediaWasmModule().catch(() => null);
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
            helper = new Worker(new URL('source-zip-media-slice-worker.js', import.meta.url), {type: 'module'});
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
 * @param {((port: MessagePort) => void)|null} [onPortCreated=null]
 * @param {(() => void)|null} [onAbnormalDispose=null]
 * @returns {import('./source-zip-media-pack.js').MediaHelperWorkerSession}
 */
function createHelperWorkerSession(signal, onPortCreated = null, onAbnormalDispose = null) {
    /** @type {Worker|null} */
    let helper = null;
    /** @type {MessagePort|null} */
    let port = null;
    let disposed = signal?.aborted === true;
    let nextUnitId = 1;
    let directSubPortAttached = false;
    /** @type {Promise<MessagePort|null>|null} */
    let readyPromise = null;
    /** @type {((value: MessagePort|null) => void)|null} */
    let resolvePoolReady = null;
    /** @type {Map<number, {resolve: (value: {result: import('./source-zip-media-pack.js').PackedSourceZipMediaSliceResult|null, payloadChunks?: Uint8Array[], directBaseOffset?: number, directByteLength?: number}) => void, reject: (error: Error) => void, onValidatedRange?: import('./source-zip-media-pack.js').EmitValidatedMediaRange, onDirectRange?: (offset: number, size: number, expectedTotalBytes?: number) => void}>} */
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

    const dispose = (abnormal = false) => {
        if (disposed) { return; }
        disposed = true;
        signal?.removeEventListener('abort', onAbort);
        if (abnormal && typeof onAbnormalDispose === 'function') {
            try { onAbnormalDispose(); } catch (_) { /* ignore */ }
        }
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
        dispose(true);
    };
    signal?.addEventListener('abort', onAbort, {once: true});

    const ensureReady = () => {
        if (disposed) { return Promise.resolve(null); }
        readyPromise ??= getHelperWasmModule().then((wasmModule) => {
            if (disposed || typeof MessageChannel !== 'function') { return null; }
            try {
                helper = new Worker(new URL('source-zip-media-slice-worker.js', import.meta.url), {type: 'module'});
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
                    if (port !== null && typeof onPortCreated === 'function') {
                        onPortCreated(port);
                    }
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
                if (messageType === 'unit-range-direct') {
                    const cb = entry.onDirectRange;
                    if (typeof cb === 'function') {
                        const offset = /** @type {unknown} */ (Reflect.get(rawMessage, 'offset'));
                        const size = /** @type {unknown} */ (Reflect.get(rawMessage, 'size'));
                        const expectedTotalBytes = /** @type {unknown} */ (Reflect.get(rawMessage, 'expectedTotalBytes'));
                        if (typeof offset === 'number' && typeof size === 'number') {
                            cb(offset, size, typeof expectedTotalBytes === 'number' ? expectedTotalBytes : void 0);
                        }
                    }
                    return;
                }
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
                    const rawDirectBaseOffset = /** @type {unknown} */ (Reflect.get(rawMessage, 'directBaseOffset'));
                    const rawDirectByteLength = /** @type {unknown} */ (Reflect.get(rawMessage, 'directByteLength'));
                    const directBaseOffset = typeof rawDirectBaseOffset === 'number' ? rawDirectBaseOffset : void 0;
                    const directByteLength = typeof rawDirectByteLength === 'number' ? rawDirectByteLength : void 0;
                    entry.resolve({
                        result: value,
                        ...(payloadChunks !== void 0 ? {payloadChunks} : {}),
                        ...(directBaseOffset !== void 0 ? {directBaseOffset} : {}),
                        ...(directByteLength !== void 0 ? {directByteLength} : {}),
                    });
                    return;
                }
                entry.resolve({result: null});
            };
            const onWorkerError = () => {
                dispose(true);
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
        attachDirectSubPort(subPort, payloadOffset, maxDataBytes, appendMode = false) {
            if (disposed || port === null || directSubPortAttached) {
                try { subPort.postMessage({type: 'direct-sub-port-end'}); } catch (_) { /* ignore */ }
                try { subPort.close(); } catch (_) { /* ignore */ }
                return false;
            }
            try {
                port.postMessage({type: 'set-direct-write-port', port: subPort, payloadOffset, maxDataBytes, ...(appendMode ? {appendMode: true} : {})}, [subPort]);
                directSubPortAttached = true;
                return true;
            } catch {
                try { subPort.close(); } catch { /* ignore */ }
                return false;
            }
        },
        hasDirectSubPort() {
            return directSubPortAttached;
        },
        async runUnit(request, options = {}) {
            const activePort = await ensureReady();
            if (activePort === null || disposed) { return {result: null}; }
            const unitId = nextUnitId++;
            const collectPayload = options.collectPayload === true;
            const streamRanges = collectPayload || typeof options.onValidatedRange === 'function';
            const allowDirectSubPort = options.allowDirectSubPort === true && directSubPortAttached;
            return await new Promise((resolve, reject) => {
                pending.set(unitId, {
                    resolve,
                    reject,
                    onValidatedRange: options.onValidatedRange,
                    onDirectRange: options.onDirectRange,
                });
                try {
                    activePort.postMessage(
                        {type: 'run-unit', unitId, request, streamRanges, collectPayload, allowDirectSubPort},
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
    let compressedTotal = 0;
    let sortedByOffset = true;
    let prevOffset = -1;
    let runByteStart = -1;
    let runByteEnd = -1;
    for (let i = 0; i < imageCount; ++i) {
        const row = keptRows[i];
        const base = row * COMPACT_METADATA_WORDS;
        const filenameStart = metadata[base + 5];
        const filenameEnd = row + 1 < count ? metadata[base + COMPACT_METADATA_WORDS + 5] : filenames.length;
        const filenameLen = filenameEnd - filenameStart;
        const offset = metadata[base];
        const cSize = metadata[base + 1];
        if (offset < prevOffset) { sortedByOffset = false; }
        prevOffset = offset;
        compressedTotal += cSize;
        offsets[i] = offset;
        compressedSizes[i] = cSize;
        uncompressedSizes[i] = metadata[base + 2];
        compressionMethods[i] = metadata[base + 3];
        signatures[i] = metadata[base + 4] >>> 0;
        rawFilenameOffsets[i] = nameCursor;
        if (runByteStart < 0) {
            runByteStart = filenameStart;
            runByteEnd = filenameEnd;
        } else if (filenameStart === runByteEnd) {
            runByteEnd = filenameEnd;
        } else {
            rawFilenamesData.set(filenames.subarray(runByteStart, runByteEnd), nameCursor - (runByteEnd - runByteStart));
            runByteStart = filenameStart;
            runByteEnd = filenameEnd;
        }
        nameCursor += filenameLen;
    }
    if (runByteStart >= 0 && runByteEnd > runByteStart) {
        rawFilenamesData.set(filenames.subarray(runByteStart, runByteEnd), nameCursor - (runByteEnd - runByteStart));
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
        compressedTotal,
        sortedByOffset,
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
    let closeDirectWritePort = (/** @type {boolean} */ _abortSubPorts = false) => {};
    let directCompletedCleanly = false;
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
        /** @type {MessagePort|null} */
        let directWritePort = null;
        let directPayloadOffset = 0;
        let directMaxDataBytes = 0;
        /** @type {import('./dictionary-generation-media-store.js').GenerationMediaGeometry|null} */
        let directWriteGeometry = null;
        let directWriteCount = 0;
        let legacyFallbackRangeEmitted = false;
        let nextDirectAppendRequestId = 1;
        /** @type {Map<number, {resolve: (value: {offset: number, byteLength: number}) => void, reject: (error: Error) => void}>} */
        const pendingDirectAppends = new Map();
        const rejectPendingDirectAppends = (/** @type {string} */ message) => {
            if (pendingDirectAppends.size === 0) { return; }
            const error = new Error(message);
            const waiters = [...pendingDirectAppends.values()];
            pendingDirectAppends.clear();
            for (const waiter of waiters) {
                waiter.reject(error);
            }
        };
        let nextSubPortId = 1;
        /** @type {Map<import('./source-zip-media-pack.js').MediaHelperWorkerSession, number>} */
        const sessionSubPortIds = new Map();
        /** @type {Set<import('./source-zip-media-pack.js').MediaHelperWorkerSession>} */
        const activeHelperSessions = new Set();
        /** @type {import('./dictionary-generation-media-store.js').GenerationMediaGeometry|null} */
        let activeGeometry = null;
        /**
         * Attaches a direct write sub-port from `directWritePort` to one helper
         * slice worker session when direct writing is active for v3 or v5.
         * @param {import('./source-zip-media-pack.js').MediaHelperWorkerSession} session
         */
        const tryAttachDirectSubPortToSession = (session) => {
            if (
                directWritePort === null ||
                activeGeometry === null ||
                !(activeGeometry.version === 3 || (activeGeometry.version === 5 && !legacyFallbackRangeEmitted)) ||
                !geometryMatchesDirect(activeGeometry) ||
                typeof session.attachDirectSubPort !== 'function' ||
                session.hasDirectSubPort?.() === true ||
                typeof MessageChannel !== 'function'
            ) {
                return;
            }
            const subChannel = new MessageChannel();
            const subPortId = nextSubPortId++;
            const appendMode = activeGeometry.version === 5;
            try {
                directWritePort.postMessage({type: 'attach-sub-port', port: subChannel.port1, subPortId}, [subChannel.port1]);
                if (session.attachDirectSubPort(subChannel.port2, directPayloadOffset, directMaxDataBytes, appendMode)) {
                    sessionSubPortIds.set(session, subPortId);
                } else {
                    try { directWritePort.postMessage({type: 'detach-sub-port', subPortId}); } catch { /* ignore */ }
                }
            } catch {
                try { subChannel.port1.close(); } catch { /* ignore */ }
                try { subChannel.port2.close(); } catch { /* ignore */ }
            }
        };
        closeDirectWritePort = (abortSubPorts = false) => {
            if (directWritePort === null) { return; }
            const port = directWritePort;
            directWritePort = null;
            rejectPendingDirectAppends('Direct media write port closed');
            try { port.onmessage = null; } catch (_) { /* ignore */ }
            try {
                port.postMessage({
                    type: 'direct-write-end',
                    count: directWriteCount,
                    ...(abortSubPorts ? {abortSubPorts: true} : {}),
                });
            } catch (_) { /* ignore */ }
            try { port.close(); } catch (_) { /* ignore */ }
        };
        /**
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
         * @returns {boolean}
         */
        const geometryMatchesDirect = (geometry) => {
            if (directWriteGeometry === null) { return false; }
            if (
                geometry.version !== directWriteGeometry.version ||
                geometry.slotCount !== directWriteGeometry.slotCount ||
                geometry.count !== directWriteGeometry.count
            ) {
                return false;
            }
            if (geometry.version === 3) {
                return directWriteGeometry.version === 3 && geometry.indexBytes === directWriteGeometry.indexBytes;
            }
            return (
                directWriteGeometry.version !== 3 &&
                geometry.prefix === directWriteGeometry.prefix &&
                geometry.suffix === directWriteGeometry.suffix &&
                geometry.firstId === directWriteGeometry.firstId
            );
        };
        /**
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
         */
        const emitGeometryReady = (geometry) => {
            activeGeometry = geometry;
            for (const session of activeHelperSessions) {
                tryAttachDirectSubPortToSession(session);
            }
            if (boostPort === null) { return; }
            try {
                boostPort.postMessage({type: 'geometry-ready', geometry});
            } catch (_) {
                // Main thread already closed or terminated.
            }
        };
        if (rawBoostPort instanceof MessagePort) {
            boostPort = rawBoostPort;
            boostPort.addEventListener('message', (event) => {
                const msg = /** @type {unknown} */ (event.data);
                if (msg === null || typeof msg !== 'object') { return; }
                const msgType = /** @type {unknown} */ (Reflect.get(msg, 'type'));
                if (msgType === 'boost' && !boosted) {
                    boosted = true;
                    for (const listener of boostListeners) {
                        if (typeof listener === 'function') { listener(); }
                    }
                    boostListeners.clear();
                    return;
                }
                if (msgType === 'direct-write-port' && directWritePort === null) {
                    const port = /** @type {unknown} */ (Reflect.get(msg, 'port'));
                    const payloadOffset = /** @type {unknown} */ (Reflect.get(msg, 'payloadOffset'));
                    const maxDataBytes = /** @type {unknown} */ (Reflect.get(msg, 'maxDataBytes'));
                    const geometry = /** @type {unknown} */ (Reflect.get(msg, 'geometry'));
                    if (
                        port instanceof MessagePort &&
                        typeof payloadOffset === 'number' && Number.isSafeInteger(payloadOffset) && payloadOffset >= 0 &&
                        typeof maxDataBytes === 'number' && Number.isSafeInteger(maxDataBytes) && maxDataBytes > 0 &&
                        geometry !== null && typeof geometry === 'object'
                    ) {
                        directWritePort = port;
                        directPayloadOffset = payloadOffset;
                        directMaxDataBytes = maxDataBytes;
                        directWriteGeometry = /** @type {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} */ (geometry);
                        port.onmessage = (ackEvent) => {
                            const ack = /** @type {unknown} */ (ackEvent.data);
                            if (ack === null || typeof ack !== 'object') { return; }
                            const ackType = /** @type {unknown} */ (Reflect.get(ack, 'type'));
                            const reqId = /** @type {unknown} */ (Reflect.get(ack, 'requestId'));
                            if (typeof reqId !== 'number') { return; }
                            const waiter = pendingDirectAppends.get(reqId);
                            if (typeof waiter === 'undefined') { return; }
                            pendingDirectAppends.delete(reqId);
                            if (ackType === 'appendChunks-ack') {
                                const offset = /** @type {unknown} */ (Reflect.get(ack, 'offset'));
                                const byteLength = /** @type {unknown} */ (Reflect.get(ack, 'byteLength'));
                                if (typeof offset === 'number' && typeof byteLength === 'number') {
                                    waiter.resolve({offset, byteLength});
                                    return;
                                }
                            }
                            const errMsg = /** @type {unknown} */ (Reflect.get(ack, 'error'));
                            waiter.reject(new Error(typeof errMsg === 'string' ? errMsg : 'Direct media append failed'));
                        };
                        port.start?.();
                        for (const session of activeHelperSessions) {
                            tryAttachDirectSubPortToSession(session);
                        }
                    } else if (port instanceof MessagePort) {
                        try { port.close(); } catch (_) { /* ignore */ }
                    }
                }
            });
            boostPort.start?.();
        }
        /** @type {unknown} */
        const suppliedWasmModule = payloadObject !== null ? Reflect.get(payloadObject, 'wasmModule') : null;
        if (suppliedWasmModule instanceof WebAssembly.Module) {
            setMediaWasmModule(suppliedWasmModule);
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
        const deviceMemory = typeof navigator !== 'undefined' && typeof Reflect.get(navigator, 'deviceMemory') === 'number' ?
            Number(Reflect.get(navigator, 'deviceMemory')) :
            null
        const lowMemory = deviceMemory !== null && deviceMemory <= 4
        const canSplitValidation = (
            hardwareConcurrency >= 4 &&
            imageCount >= PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT &&
            typeof Worker === 'function'
        )
        let parallelSliceCount = 1
        if (hardwareConcurrency >= 12) {
            parallelSliceCount = 6
        } else if (hardwareConcurrency >= 8) {
            parallelSliceCount = 4
        } else if (hardwareConcurrency >= 4) {
            parallelSliceCount = 2
        }
        let boostedWorkerCount = 2
        if (!lowMemory && hardwareConcurrency >= 10) {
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
            createWorkerSession: (signal) => {
                /** @type {import('./source-zip-media-pack.js').MediaHelperWorkerSession} */
                const session = createHelperWorkerSession(
                    signal,
                    () => { tryAttachDirectSubPortToSession(session) },
                    () => {
                        const subPortId = sessionSubPortIds.get(session)
                        if (typeof subPortId === 'number' && directWritePort !== null) {
                            sessionSubPortIds.delete(session)
                            try { directWritePort.postMessage({type: 'detach-sub-port', subPortId}) } catch (_) { /* ignore */ }
                        }
                    },
                )
                activeHelperSessions.add(session)
                const originalDispose = session.dispose
                session.dispose = () => {
                    activeHelperSessions.delete(session)
                    sessionSubPortIds.delete(session)
                    originalDispose()
                }
                return session
            },
            onDirectRangeEmitted: (geometry, offset, size, expectedTotalBytes) => {
                ++directWriteCount
                self.postMessage({
                    type: 'payload-range-direct',
                    geometry,
                    offset,
                    size,
                    ...(typeof expectedTotalBytes === 'number' ? {expectedTotalBytes} : {}),
                })
            },
            appendElidedChunksDirect: async (geometry, chunks) => {
                if (
                    directWritePort === null ||
                    legacyFallbackRangeEmitted ||
                    geometry.version !== 5 ||
                    !geometryMatchesDirect(geometry)
                ) {
                    return null
                }
                /** @type {Uint8Array[]} */
                const ownedChunks = []
                /** @type {Set<ArrayBuffer>} */
                const transferBuffers = new Set()
                let totalBytes = 0
                for (const item of chunks) {
                    let owned
                    if (item instanceof Uint8Array) {
                        const buf = item.buffer
                        owned = (
                            buf instanceof ArrayBuffer &&
                            Reflect.get(buf, 'resizable') !== true &&
                            item.byteOffset === 0 &&
                            item.byteLength <= buf.byteLength &&
                            !transferBuffers.has(buf)
                        ) ?
                            item :
                            Uint8Array.from(item)
                    } else {
                        owned = new Uint8Array(await item.arrayBuffer())
                    }
                    if (owned.byteLength <= 0) { continue }
                    transferBuffers.add(owned.buffer)
                    ownedChunks.push(owned)
                    totalBytes += owned.byteLength
                }
                if (totalBytes <= 0) { return {offset: 0, byteLength: 0} }
                const requestId = nextDirectAppendRequestId++
                const activePort = directWritePort
                if (activePort === null) { return null }
                const ack = await /** @type {Promise<{offset: number, byteLength: number}>} */ (new Promise((resolve, reject) => {
                    pendingDirectAppends.set(requestId, {resolve, reject})
                    try {
                        activePort.postMessage({type: 'appendChunks', requestId, chunks: ownedChunks}, [...transferBuffers])
                    } catch (error) {
                        pendingDirectAppends.delete(requestId)
                        reject(error instanceof Error ? error : new Error(String(error)))
                    }
                }))
                ++directWriteCount
                self.postMessage({
                    type: 'payload-range-direct',
                    geometry,
                    offset: ack.offset,
                    size: ack.byteLength,
                })
                return ack
            },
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
                directWritePort !== null &&
                rangeData instanceof Uint8Array &&
                rangeData.buffer instanceof ArrayBuffer &&
                Reflect.get(rangeData.buffer, 'resizable') !== true &&
                rangeData.byteOffset === 0 &&
                rangeData.byteLength > 0 &&
                rangeData.byteLength <= rangeData.buffer.byteLength &&
                offset + rangeData.byteLength <= directMaxDataBytes &&
                geometryMatchesDirect(geometry)
            ) {
                const size = rangeData.byteLength
                const minSize = (
                    typeof expectedTotalBytes === 'number' &&
                    Number.isSafeInteger(expectedTotalBytes) &&
                    expectedTotalBytes > 0 &&
                    expectedTotalBytes <= directMaxDataBytes
                ) ?
                    (directPayloadOffset + expectedTotalBytes) :
                    0
                directWritePort.postMessage(
                    {type: 'writeAt', offset: directPayloadOffset + offset, chunk: rangeData, minSize},
                    [rangeData.buffer],
                )
                ++directWriteCount
                self.postMessage({
                    type: 'payload-range-direct',
                    geometry,
                    offset,
                    size,
                    ...(typeof expectedTotalBytes === 'number' ? {expectedTotalBytes} : {}),
                })
                return
            }
            legacyFallbackRangeEmitted = true
            if (
                rangeData instanceof Uint8Array &&
                rangeData.buffer instanceof ArrayBuffer &&
                Reflect.get(rangeData.buffer, 'resizable') !== true &&
                rangeData.byteOffset === 0 &&
                rangeData.byteLength > 0 &&
                rangeData.byteLength <= rangeData.buffer.byteLength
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
        const exceedsV2PackedCap = imageCatalog !== null && (imageCatalog.compressedTotal ?? 0) > 256 * 1024 * 1024
        let packed = (allowGenerationMedia && !exceedsV2PackedCap) ?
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
                emitGeometryReady,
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
                emittedV2Range ? void 0 : emitGeometryReady,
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
        directCompletedCleanly = true;
        closeDirectWritePort(false);
        // eslint-disable-next-line @stylistic/semi
        const {blob, plan, ...metrics} = packed
        self.postMessage({type: 'result', value: {blob, plan, metrics}}, [plan.index.buffer]);
    } catch (_) {
        // A malformed or unreferenced image declines speculative preparation.
        // The importer can still resolve the actually referenced entries.
        closeDirectWritePort(true);
        self.postMessage({type: 'result', value: null});
    } finally {
        closeDirectWritePort(!directCompletedCleanly);
        if (boostPort !== null) {
            try { boostPort.close(); } catch (_) { /* ignore */ }
            boostPort = null;
        }
    }
}
