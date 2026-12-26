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
    await prepare(data);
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
            ]);
        } catch (_) {
            cleanup();
            resolve(null);
        }
    }));
}

const COMPACT_METADATA_WORDS = 6;

/**
 * Reconstructs image-only entry descriptors from a validated central directory
 * snapshot transferred from the importer. Every local header, filename, stream,
 * and CRC32 is still validated directly against `archive` below.
 * @param {unknown} rawDirectory
 * @returns {import('@zip.js/zip.js').Entry[]|null}
 */
function buildImageEntriesFromCompactDirectory(rawDirectory) {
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
    /** @type {import('@zip.js/zip.js').Entry[]} */
    const imageEntries = [];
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
        const isCommonImageSuffix = (
            (filenameLen > 4 && filenames[filenameEnd - 4] === 0x2e && (
                (filenames[filenameEnd - 3] === 0x6a && filenames[filenameEnd - 2] === 0x70 && filenames[filenameEnd - 1] === 0x67) || // .jpg
                (filenames[filenameEnd - 3] === 0x70 && filenames[filenameEnd - 2] === 0x6e && filenames[filenameEnd - 1] === 0x67) // .png
            )) ||
            (filenameLen > 5 && filenames[filenameEnd - 5] === 0x2e && (
                (filenames[filenameEnd - 4] === 0x77 && filenames[filenameEnd - 3] === 0x65 && filenames[filenameEnd - 2] === 0x62 && filenames[filenameEnd - 1] === 0x70) || // .webp
                (filenames[filenameEnd - 4] === 0x6a && filenames[filenameEnd - 3] === 0x70 && filenames[filenameEnd - 2] === 0x65 && filenames[filenameEnd - 1] === 0x67) // .jpeg
            ))
        );
        if (!isCommonImageSuffix && filenameLen > 5 && filenames[filenameEnd - 5] === 0x2e && filenames[filenameEnd - 4] === 0x6a && filenames[filenameEnd - 3] === 0x73 && filenames[filenameEnd - 2] === 0x6f && filenames[filenameEnd - 1] === 0x6e) {
            continue;
        }
        const filename = decodeFilename(filenameStart, filenameEnd);
        if (!isCommonImageSuffix && getImageMediaTypeFromFileName(filename) === null) { continue; }
        imageEntries.push(/** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ ({
            filename,
            rawFilename: filenames.subarray(filenameStart, filenameEnd),
            offset: metadata[base],
            compressedSize: metadata[base + 1],
            uncompressedSize: metadata[base + 2],
            compressionMethod,
            signature: metadata[base + 4],
            encrypted: false,
            directory: false,
        })));
    }
    return imageEntries;
}

/** @param {unknown} payload */
async function prepare(payload) {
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
        const suppliedWasmModule = payloadObject !== null ? Reflect.get(payloadObject, 'wasmModule') : null;
        if (suppliedWasmModule instanceof WebAssembly.Module) {
            setTermBankWasmModule(suppliedWasmModule);
            cachedHelperWasmModulePromise = Promise.resolve(suppliedWasmModule);
        }
        let imageEntries = buildImageEntriesFromCompactDirectory(compactDirectory);
        if (imageEntries === null) {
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
        /* eslint-disable @stylistic/semi */
        const hardwareConcurrency = globalThis.navigator?.hardwareConcurrency ?? 0
        const canSplitValidation = (
            hardwareConcurrency >= 4 &&
            imageEntries.length >= PARALLEL_SOURCE_ZIP_MEDIA_MIN_COUNT &&
            typeof Worker === 'function'
        )
        const parallelSliceCount = hardwareConcurrency >= 12 ? 6 : (hardwareConcurrency >= 8 ? 4 : 2)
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
                imageEntries,
                rawReader,
                () => {},
                emitV2PayloadRange,
                canSplitValidation ? validateSliceInHelperWorker : void 0,
                true,
                parallelSliceCount,
            ) :
            null
        if (packed === null && allowPathGenerationMedia && imageEntries.length >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT) {
            const canSplitPathValidation = (
                hardwareConcurrency >= 4 &&
                imageEntries.length >= PARALLEL_SOURCE_ZIP_PATH_MEDIA_MIN_COUNT &&
                typeof Worker === 'function'
            )
            packed = await preparePackedSourceZipMediaPathIndex(
                archive,
                imageEntries,
                rawReader,
                () => {},
                emittedV2Range ? void 0 : emitPayloadRange,
                canSplitPathValidation ? validateSliceInHelperWorker : void 0,
                true,
                parallelSliceCount,
            )
        }
        /* eslint-enable @stylistic/semi */
        if (packed === null) {
            if (allowExternalMedia && imageEntries.length >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT) {
                const canSplitExternal = (
                    hardwareConcurrency >= 4 &&
                    imageEntries.length >= PARALLEL_EXTERNAL_SOURCE_ZIP_MEDIA_MIN_COUNT &&
                    typeof Worker === 'function'
                );
                const externalPacked = await preparePackedExternalSourceZipMedia(
                    archive,
                    imageEntries,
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
    }
}
