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

import {RetryablePromiseCache} from '../core/retryable-promise-cache.js';
import {safePerformance} from '../core/safe-performance.js';
import {DictionarySourceIntegrityError} from './dictionary-source-integrity-error.js';
import {MEDIA_ZIP_BATCH_MAX_FILES, RAW_ZIP_BATCH_MAX_FILES} from './term-bank-source-limits.js';

const MAX_WASM_MEDIA_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_WASM_RAW_ZIP_MEDIA_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_WASM_MEDIA_INPUT_GAP_RATIO = 1 / 8;

/** @typedef {{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename?: string}} CompressedTermBankSource */
/** @typedef {{memory: WebAssembly.Memory, wasm_reset_heap: () => void, wasm_alloc: (size: number) => number, inflate_zip_media_batch: (...args: number[]) => number, pack_zip_media_batch?: (...args: number[]) => number, pack_zip_media_batch_webp_compact?: (...args: number[]) => number, pack_raw_zip_media_batch?: (...args: number[]) => number, pack_raw_zip_media_batch_webp_compact?: (...args: number[]) => number, pack_raw_zip_media_batch_webp_compact_v5?: (...args: number[]) => number, validate_raw_zip_media_batch?: (...args: number[]) => number, compact_webp_block_headers_v5?: (...args: number[]) => number}} MediaWasmExports */

export class TermBankWasmResourceError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        /** @override */
        this.name = 'TermBankWasmResourceError';
    }
}

const mediaWasmCache = new RetryablePromiseCache();
const mediaWasmModuleCache = new RetryablePromiseCache();
/** @type {WebAssembly.Module|null} */
let suppliedMediaWasmModule = null;

/**
 * Compiles the stateless WASM module once so media workers can reuse it
 * through structured cloning without importing the full term-bank parser.
 * @returns {Promise<WebAssembly.Module>}
 */
export async function compileMediaWasmModule() {
    if (suppliedMediaWasmModule !== null) { return suppliedMediaWasmModule; }
    return await mediaWasmModuleCache.get(async () => {
        const url = new URL('../../lib/term-bank-parser.wasm', import.meta.url);
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Failed to load term-bank parser WASM: ${response.status}`);
        }
        if (typeof WebAssembly.compileStreaming === 'function') {
            try {
                return await WebAssembly.compileStreaming(response.clone());
            } catch {
                // Fall back to arrayBuffer compilation when MIME or mock responses disallow streaming.
            }
        }
        return await WebAssembly.compile(await response.arrayBuffer());
    });
}

/**
 * Supplies an already-compiled module to a media worker before its first batch.
 * @param {WebAssembly.Module} module
 * @throws {TypeError} If module is not a compiled WebAssembly module.
 */
export function setMediaWasmModule(module) {
    if (!(module instanceof WebAssembly.Module)) {
        throw new TypeError('Media WASM module is invalid');
    }
    suppliedMediaWasmModule = module;
}

/**
 * Eagerly starts WASM instantiation so it overlaps initial archive Blob reads.
 */
export function preinstantiateMediaWasm() {
    void getMediaWasm().catch(() => {});
}

/**
 * Best-effort idle warmup of `pack_raw_zip_media_batch_webp_compact_v5` and
 * `inflate_zip_media_batch` on an ephemeral instance so V8 TurboFan tiers up
 * the shared module before media workers run on the first import.
 * @param {WebAssembly.Module} module
 * @returns {Promise<void>}
 */
export async function prewarmZipMediaWasm(module) {
    try {
        if (!(module instanceof WebAssembly.Module)) { return; }
        const instance = await WebAssembly.instantiate(module, {});
        const exports = /** @type {WebAssembly.Exports & Partial<MediaWasmExports>} */ (instance.exports);
        if (
            !(exports.memory instanceof WebAssembly.Memory) ||
            typeof exports.wasm_reset_heap !== 'function' ||
            typeof exports.wasm_alloc !== 'function' ||
            typeof exports.inflate_zip_media_batch !== 'function'
        ) {
            return;
        }
        // Minimal valid 256-byte VP8 WebP payload (RIFF..WEBP VP8 .. keyframe sig).
        const webpSize = 256;
        const webp = new Uint8Array(webpSize);
        const wv = new DataView(webp.buffer);
        webp.set([0x52, 0x49, 0x46, 0x46], 0);
        wv.setUint32(4, webpSize - 8, true);
        webp.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20], 8);
        wv.setUint32(16, webpSize - 20, true);
        webp[23] = 0x9d;
        webp[24] = 0x01;
        webp[25] = 0x2a;
        let c = 0xffffffff;
        for (let i = 0; i < webpSize; ++i) {
            c ^= webp[i];
            for (let b = 0; b < 8; ++b) { c = (c & 1) ? ((c >>> 1) ^ 0xedb88320) : (c >>> 1); }
        }
        const sig = (c ^ 0xffffffff) >>> 0;
        const count = 64;
        const fn = new TextEncoder().encode('img/a.webp');
        const entrySize = 30 + fn.byteLength + webpSize;
        const rawBytes = new Uint8Array(count * entrySize);
        const fns = new Uint8Array(count * fn.byteLength);
        const headerOffsets = new Uint32Array(count);
        const compLens = new Uint32Array(count);
        const uncompLens = new Uint32Array(count);
        const methods = new Uint8Array(count);
        const methodU32s = new Uint32Array(count);
        const sigs = new Uint32Array(count);
        const fnOffsets = new Uint32Array(count + 1);
        const blockIds = new Uint32Array(count);
        const payloadOffsets = new Uint32Array(count);
        const rv = new DataView(rawBytes.buffer);
        for (let i = 0; i < count; ++i) {
            const off = i * entrySize;
            rv.setUint32(off, 0x04034b50, true);
            rv.setUint16(off + 8, 0, true);
            rv.setUint32(off + 14, sig, true);
            rv.setUint32(off + 18, webpSize, true);
            rv.setUint32(off + 22, webpSize, true);
            rv.setUint16(off + 26, fn.byteLength, true);
            rawBytes.set(fn, off + 30);
            rawBytes.set(webp, off + 30 + fn.byteLength);
            fns.set(fn, i * fn.byteLength);
            headerOffsets[i] = off;
            payloadOffsets[i] = off + 30 + fn.byteLength;
            compLens[i] = webpSize;
            uncompLens[i] = webpSize;
            methods[i] = 0;
            methodU32s[i] = 0;
            sigs[i] = sig;
            fnOffsets[i] = i * fn.byteLength;
            blockIds[i] = 0;
        }
        fnOffsets[count] = count * fn.byteLength;
        exports.wasm_reset_heap();
        const rawPtr = exports.wasm_alloc(rawBytes.byteLength);
        const hoPtr = exports.wasm_alloc(count * 4);
        const poPtr = exports.wasm_alloc(count * 4);
        const clPtr = exports.wasm_alloc(count * 4);
        const ulPtr = exports.wasm_alloc(count * 4);
        const mPtr = exports.wasm_alloc(count);
        const m32Ptr = exports.wasm_alloc(count * 4);
        const sPtr = exports.wasm_alloc(count * 4);
        const fnPtr = exports.wasm_alloc(fns.byteLength);
        const fnoPtr = exports.wasm_alloc((count + 1) * 4);
        const bidPtr = exports.wasm_alloc(count * 4);
        const outPtr = exports.wasm_alloc(count * webpSize);
        const scrPtr = exports.wasm_alloc(count * webpSize);
        const modesPtr = exports.wasm_alloc(count * 2);
        const doPtr = exports.wasm_alloc(count * 4);
        const obidPtr = exports.wasm_alloc(count * 4);
        const otplPtr = exports.wasm_alloc(count * 48);
        const ocntPtr = exports.wasm_alloc(4);
        const mem = new Uint8Array(exports.memory.buffer);
        mem.set(rawBytes, rawPtr);
        mem.set(fns, fnPtr);
        new Uint32Array(exports.memory.buffer, hoPtr, count).set(headerOffsets);
        new Uint32Array(exports.memory.buffer, poPtr, count).set(payloadOffsets);
        new Uint32Array(exports.memory.buffer, clPtr, count).set(compLens);
        new Uint32Array(exports.memory.buffer, ulPtr, count).set(uncompLens);
        new Uint8Array(exports.memory.buffer, mPtr, count).set(methods);
        new Uint32Array(exports.memory.buffer, m32Ptr, count).set(methodU32s);
        new Uint32Array(exports.memory.buffer, sPtr, count).set(sigs);
        new Uint32Array(exports.memory.buffer, fnoPtr, count + 1).set(fnOffsets);
        new Uint32Array(exports.memory.buffer, bidPtr, count).set(blockIds);
        for (let pass = 0; pass < 16; ++pass) {
            exports.inflate_zip_media_batch(rawPtr, rawBytes.byteLength, poPtr, clPtr, ulPtr, m32Ptr, sPtr, count, outPtr, count * webpSize, 0);
            if (typeof exports.pack_raw_zip_media_batch_webp_compact_v5 === 'function') {
                exports.pack_raw_zip_media_batch_webp_compact_v5(
                    rawPtr,
                    rawBytes.byteLength,
                    hoPtr,
                    clPtr,
                    ulPtr,
                    mPtr,
                    sPtr,
                    fnPtr,
                    fns.byteLength,
                    fnoPtr,
                    bidPtr,
                    count,
                    outPtr,
                    count * webpSize,
                    scrPtr,
                    count * webpSize,
                    modesPtr,
                    doPtr,
                    obidPtr,
                    otplPtr,
                    ocntPtr,
                );
            }
        }
        exports.wasm_reset_heap();
    } catch (_) {
        // Best-effort idle warmup; real imports handle errors normally.
    }
}

/**
 * @returns {Promise<MediaWasmExports>}
 */
async function getMediaWasm() {
    return await mediaWasmCache.get(async () => {
        const module = await compileMediaWasmModule();
        const instance = await WebAssembly.instantiate(module, {});
        const exports = /** @type {WebAssembly.Exports & Partial<MediaWasmExports>} */ (instance.exports);
        if (
            !(exports.memory instanceof WebAssembly.Memory) ||
            typeof exports.wasm_reset_heap !== 'function' ||
            typeof exports.wasm_alloc !== 'function' ||
            typeof exports.inflate_zip_media_batch !== 'function'
        ) {
            throw new Error('media wasm validator exports are invalid');
        }
        return /** @type {MediaWasmExports} */ ({
            memory: exports.memory,
            wasm_reset_heap: exports.wasm_reset_heap,
            wasm_alloc: exports.wasm_alloc,
            inflate_zip_media_batch: exports.inflate_zip_media_batch,
            pack_zip_media_batch: typeof exports.pack_zip_media_batch === 'function' ? exports.pack_zip_media_batch : void 0,
            pack_zip_media_batch_webp_compact: typeof exports.pack_zip_media_batch_webp_compact === 'function' ? exports.pack_zip_media_batch_webp_compact : void 0,
            pack_raw_zip_media_batch: typeof exports.pack_raw_zip_media_batch === 'function' ? exports.pack_raw_zip_media_batch : void 0,
            pack_raw_zip_media_batch_webp_compact: typeof exports.pack_raw_zip_media_batch_webp_compact === 'function' ? exports.pack_raw_zip_media_batch_webp_compact : void 0,
            pack_raw_zip_media_batch_webp_compact_v5: typeof exports.pack_raw_zip_media_batch_webp_compact_v5 === 'function' ? exports.pack_raw_zip_media_batch_webp_compact_v5 : void 0,
            validate_raw_zip_media_batch: typeof exports.validate_raw_zip_media_batch === 'function' ? exports.validate_raw_zip_media_batch : void 0,
            compact_webp_block_headers_v5: typeof exports.compact_webp_block_headers_v5 === 'function' ? exports.compact_webp_block_headers_v5 : void 0,
        });
    });
}

/**
 * @param {MediaWasmExports} wasm
 * @param {number} size
 * @param {string} label
 * @returns {number}
 * @throws {Error}
 */
function allocateWasmBuffer(wasm, size, label) {
    // WebAssembly exposes wasm32 addresses as signed i32 results.
    const pointer = wasm.wasm_alloc(Math.max(1, size)) >>> 0;
    if (pointer === 0) {
        throw new TermBankWasmResourceError(`Failed to allocate wasm ${label} buffer`);
    }
    return pointer;
}

/**
 * @param {unknown} value
 * @returns {value is CompressedTermBankSource}
 */
export function isCompressedTermBankSource(value) {
    if (typeof value !== 'object' || value === null) { return false; }
    const record = /** @type {Record<string, unknown>} */ (value);
    const bytes = record.bytes;
    const compressionMethod = record.compressionMethod;
    const compressedSize = record.compressedSize;
    const uncompressedSize = record.uncompressedSize;
    const signature = record.signature;
    return (
        bytes instanceof Uint8Array &&
        (compressionMethod === 0 || compressionMethod === 8) &&
        typeof compressedSize === 'number' && Number.isSafeInteger(compressedSize) && compressedSize >= 0 && bytes.byteLength === compressedSize &&
        typeof uncompressedSize === 'number' && Number.isSafeInteger(uncompressedSize) && uncompressedSize >= 0 &&
        typeof signature === 'number' && Number.isInteger(signature) && signature >= 0 && signature <= 0xffffffff
    );
}

/**
 * Throws a structured error for negative validation codes returned by the WASM
 * compressed ZIP media inflate/pack batch kernels.
 * @param {number} outputLength
 * @throws {Error}
 */
function throwCompressedZipMediaValidationError(outputLength) {
    const messages = new Map([
        [-1, 'metadata or output bounds are invalid'],
        [-2, 'raw DEFLATE decoding failed'],
        [-3, 'inflated size does not match ZIP metadata'],
        [-4, 'inflated bytes do not match the ZIP CRC32'],
        [-6, 'raw DEFLATE payload has trailing bytes'],
    ]);
    const ErrorClass = [-2, -3, -4, -6].includes(outputLength) ? DictionarySourceIntegrityError : Error;
    throw new ErrorClass(`Compressed ZIP media source failed validation: ${messages.get(outputLength) ?? `code ${outputLength}`}`);
}

/**
 * Raw media batches borrow payload views into one bounded archive range. Copy
 * that range once when its gaps are small, preserving each payload's exact
 * bounds and the existing input arena limit. Other layouts keep compact copies.
 * @param {CompressedTermBankSource[]} sources
 * @param {number} compressedBytes
 * @param {ArrayBuffer} outputBuffer
 * @returns {Uint8Array<ArrayBuffer>|null}
 */
function getSharedMediaInputRange(sources, compressedBytes, outputBuffer) {
    if (sources.length < 2) { return null; }
    const first = sources[0].bytes;
    const buffer = first.buffer;
    if (!(buffer instanceof ArrayBuffer) || buffer === outputBuffer || Reflect.get(buffer, 'resizable') === true) { return null; }
    const start = first.byteOffset;
    let end = start + first.byteLength;
    for (let i = 1; i < sources.length; ++i) {
        const bytes = sources[i].bytes;
        if (bytes.buffer !== buffer || bytes.byteOffset < end) { return null; }
        end = bytes.byteOffset + bytes.byteLength;
    }
    const length = end - start;
    if (length > MAX_WASM_MEDIA_BATCH_BYTES || length - compressedBytes > compressedBytes * MAX_WASM_MEDIA_INPUT_GAP_RATIO) { return null; }
    return new Uint8Array(buffer, start, length);
}

/**
 * @param {CompressedTermBankSource[]} sources
 * @param {boolean} retainDecodedSources
 * @returns {Promise<{sources: Uint8Array[], inflateMs: number, compressedBytes: number, uncompressedBytes: number}>}
 */
async function processCompressedZipMediaBatchWasm(sources, retainDecodedSources) {
    if (!Array.isArray(sources) || sources.length === 0) {
        throw new TypeError('Compressed ZIP media sources are empty');
    }
    if (sources.length > RAW_ZIP_BATCH_MAX_FILES) {
        throw new TermBankWasmResourceError('Compressed ZIP media batch exceeds its source count budget');
    }
    let compressedBytes = 0;
    let uncompressedBytes = 0;
    let maxDeflateBytes = 0;
    for (const [index, source] of sources.entries()) {
        if (!isCompressedTermBankSource(source)) {
            throw new TypeError(`Compressed ZIP media source ${index + 1} metadata is invalid`);
        }
        compressedBytes += source.compressedSize;
        uncompressedBytes += source.uncompressedSize;
        if (source.compressionMethod === 8) { maxDeflateBytes = Math.max(maxDeflateBytes, source.uncompressedSize); }
    }
    if (
        !Number.isSafeInteger(compressedBytes) || compressedBytes > MAX_WASM_MEDIA_BATCH_BYTES ||
        !Number.isSafeInteger(uncompressedBytes) || uncompressedBytes > MAX_WASM_MEDIA_BATCH_BYTES
    ) {
        throw new TermBankWasmResourceError('Compressed ZIP media batch exceeds its memory budget');
    }

    const wasm = await getMediaWasm();
    wasm.wasm_reset_heap();
    const sharedInput = retainDecodedSources ? null : getSharedMediaInputRange(sources, compressedBytes, wasm.memory.buffer);
    const inputLength = sharedInput === null ? compressedBytes : sharedInput.byteLength;
    const inputPtr = allocateWasmBuffer(wasm, inputLength, 'ZIP media input');
    const inputOffsetsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media input offset');
    const compressedLengthsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media compressed length');
    const uncompressedLengthsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media uncompressed length');
    const compressionMethodsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media compression method');
    const signaturesPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media CRC');
    const outputOffsetsPtr = retainDecodedSources ? allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media output offset') : 0;
    const outputCapacity = retainDecodedSources ? uncompressedBytes : maxDeflateBytes;
    const outputPtr = allocateWasmBuffer(wasm, outputCapacity, 'ZIP media output');
    const input = new Uint8Array(wasm.memory.buffer);
    const inputOffsets = new Uint32Array(wasm.memory.buffer, inputOffsetsPtr, sources.length);
    const compressedLengths = new Uint32Array(wasm.memory.buffer, compressedLengthsPtr, sources.length);
    const uncompressedLengths = new Uint32Array(wasm.memory.buffer, uncompressedLengthsPtr, sources.length);
    const compressionMethods = new Uint32Array(wasm.memory.buffer, compressionMethodsPtr, sources.length);
    const signatures = new Uint32Array(wasm.memory.buffer, signaturesPtr, sources.length);
    if (sharedInput !== null) { input.set(sharedInput, inputPtr); }
    let inputOffset = 0;
    for (let i = 0; i < sources.length; ++i) {
        const source = sources[i];
        if (sharedInput === null) {
            input.set(source.bytes, inputPtr + inputOffset);
            inputOffsets[i] = inputOffset;
        } else {
            inputOffsets[i] = source.bytes.byteOffset - sharedInput.byteOffset;
        }
        compressedLengths[i] = source.compressedSize;
        uncompressedLengths[i] = source.uncompressedSize;
        compressionMethods[i] = source.compressionMethod;
        signatures[i] = source.signature >>> 0;
        inputOffset += source.compressedSize;
    }
    const startedAt = safePerformance.now();
    const outputLength = wasm.inflate_zip_media_batch(
        inputPtr,
        inputLength,
        inputOffsetsPtr,
        compressedLengthsPtr,
        uncompressedLengthsPtr,
        compressionMethodsPtr,
        signaturesPtr,
        sources.length,
        outputPtr,
        outputCapacity,
        outputOffsetsPtr,
    );
    const inflateMs = Math.max(0, safePerformance.now() - startedAt);
    if (outputLength < 0) {
        throwCompressedZipMediaValidationError(outputLength);
    }
    if (outputLength !== uncompressedBytes) {
        throw new Error('Compressed ZIP media batch returned an invalid byte length');
    }
    if (!retainDecodedSources) {
        return {sources: [], inflateMs, compressedBytes, uncompressedBytes};
    }
    const outputOffsets = new Uint32Array(wasm.memory.buffer, outputOffsetsPtr, sources.length);
    const output = new Uint8Array(wasm.memory.buffer, outputPtr, outputLength);
    const decoded = sources.map((source, index) => output.slice(outputOffsets[index], outputOffsets[index] + source.uncompressedSize));
    return {sources: decoded, inflateMs, compressedBytes, uncompressedBytes};
}

/**
 * Inflates a bounded ZIP media batch into independent, exact-length byte arrays.
 * @param {CompressedTermBankSource[]} sources
 * @returns {Promise<{sources: Uint8Array[], inflateMs: number, compressedBytes: number, uncompressedBytes: number}>}
 */
export async function inflateCompressedZipMediaBatchWasm(sources) {
    return await processCompressedZipMediaBatchWasm(sources, true);
}

/**
 * Validates all CRCs and decoded lengths with one reusable DEFLATE scratch
 * span. Stored payloads are checked in place without decoded output copies.
 * @param {CompressedTermBankSource[]} sources
 * @returns {Promise<void>}
 */
export async function validateCompressedZipMediaBatchWasm(sources) {
    await processCompressedZipMediaBatchWasm(sources, false);
}

/**
 * Validates every entry's DEFLATE stream and CRC32 while packing only the
 * tighter of (compressed, uncompressed) contiguous payload bytes into one
 * owned ArrayBuffer-backed Uint8Array or directly into a caller-supplied
 * staging buffer (eliminating ZIP local headers and negative-compression bloat).
 * @param {CompressedTermBankSource[]} sources
 * @param {Uint8Array|null} [targetBuffer=null]
 * @param {number} [targetOffset=0]
 * @returns {Promise<{bytes: Uint8Array, inflateMs: number, compactBytes: number, uncompressedBytes: number}>}
 * @throws {Error}
 */
export async function validateAndPackCompressedZipMediaBatchWasm(sources, targetBuffer = null, targetOffset = 0) {
    if (!Array.isArray(sources) || sources.length === 0) {
        throw new TypeError('Compressed ZIP media sources are empty');
    }
    if (sources.length > RAW_ZIP_BATCH_MAX_FILES) {
        throw new TermBankWasmResourceError('Compressed ZIP media batch exceeds its source count budget');
    }
    let compressedBytes = 0;
    let uncompressedBytes = 0;
    let compactBytes = 0;
    let maxScratchBytes = 0;
    for (const [index, source] of sources.entries()) {
        if (!isCompressedTermBankSource(source)) {
            throw new TypeError(`Compressed ZIP media source ${index + 1} metadata is invalid`);
        }
        compressedBytes += source.compressedSize;
        uncompressedBytes += source.uncompressedSize;
        const storedLen = source.compressionMethod === 8 ?
            Math.min(source.compressedSize, source.uncompressedSize) :
            source.uncompressedSize;
        compactBytes += storedLen;
        if (source.compressionMethod === 8 && source.compressedSize < source.uncompressedSize) {
            maxScratchBytes = Math.max(maxScratchBytes, source.uncompressedSize);
        }
    }
    if (
        !Number.isSafeInteger(compressedBytes) || compressedBytes > MAX_WASM_MEDIA_BATCH_BYTES ||
        !Number.isSafeInteger(uncompressedBytes) || uncompressedBytes > MAX_WASM_MEDIA_BATCH_BYTES ||
        !Number.isSafeInteger(compactBytes) || compactBytes > MAX_WASM_MEDIA_BATCH_BYTES
    ) {
        throw new TermBankWasmResourceError('Compressed ZIP media batch exceeds its memory budget');
    }
    const wasm = await getMediaWasm();
    if (typeof wasm.pack_zip_media_batch !== 'function') {
        throw new Error('WASM compact ZIP media packer is unavailable');
    }
    wasm.wasm_reset_heap();
    const sharedInput = getSharedMediaInputRange(sources, compressedBytes, wasm.memory.buffer);
    const inputLength = sharedInput === null ? compressedBytes : sharedInput.byteLength;
    const inputPtr = allocateWasmBuffer(wasm, inputLength, 'ZIP media input');
    const inputOffsetsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media input offset');
    const compressedLengthsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media compressed length');
    const uncompressedLengthsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media uncompressed length');
    const compressionMethodsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media compression method');
    const signaturesPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media CRC');
    const outputPtr = allocateWasmBuffer(wasm, Math.max(1, compactBytes), 'ZIP media compact output');
    const scratchPtr = maxScratchBytes > 0 ? allocateWasmBuffer(wasm, maxScratchBytes, 'ZIP media scratch') : 0;
    const input = new Uint8Array(wasm.memory.buffer);
    const inputOffsets = new Uint32Array(wasm.memory.buffer, inputOffsetsPtr, sources.length);
    const compressedLengths = new Uint32Array(wasm.memory.buffer, compressedLengthsPtr, sources.length);
    const uncompressedLengths = new Uint32Array(wasm.memory.buffer, uncompressedLengthsPtr, sources.length);
    const compressionMethods = new Uint32Array(wasm.memory.buffer, compressionMethodsPtr, sources.length);
    const signatures = new Uint32Array(wasm.memory.buffer, signaturesPtr, sources.length);
    if (sharedInput !== null) { input.set(sharedInput, inputPtr); }
    let inputOffset = 0;
    for (let i = 0; i < sources.length; ++i) {
        const source = sources[i];
        if (sharedInput === null) {
            input.set(source.bytes, inputPtr + inputOffset);
            inputOffsets[i] = inputOffset;
        } else {
            inputOffsets[i] = source.bytes.byteOffset - sharedInput.byteOffset;
        }
        compressedLengths[i] = source.compressedSize;
        uncompressedLengths[i] = source.uncompressedSize;
        compressionMethods[i] = source.compressionMethod;
        signatures[i] = source.signature >>> 0;
        inputOffset += source.compressedSize;
    }
    const startedAt = safePerformance.now();
    const outputLength = wasm.pack_zip_media_batch(
        inputPtr,
        inputLength,
        inputOffsetsPtr,
        compressedLengthsPtr,
        uncompressedLengthsPtr,
        compressionMethodsPtr,
        signaturesPtr,
        sources.length,
        outputPtr,
        compactBytes,
        scratchPtr,
        maxScratchBytes,
    );
    const inflateMs = Math.max(0, safePerformance.now() - startedAt);
    if (outputLength < 0) {
        throwCompressedZipMediaValidationError(outputLength);
    }
    if (outputLength !== compactBytes) {
        throw new Error('Compact ZIP media batch returned an invalid byte length');
    }
    const wasmSlice = new Uint8Array(wasm.memory.buffer, outputPtr, outputLength);
    /** @type {Uint8Array} */
    let bytes;
    if (
        targetBuffer instanceof Uint8Array &&
        targetOffset >= 0 &&
        targetOffset + outputLength <= targetBuffer.byteLength
    ) {
        targetBuffer.set(wasmSlice, targetOffset);
        bytes = targetBuffer.subarray(targetOffset, targetOffset + outputLength);
    } else {
        bytes = new Uint8Array(new ArrayBuffer(outputLength));
        bytes.set(wasmSlice);
    }
    return {bytes, inflateMs, compactBytes, uncompressedBytes};
}

/**
 * Inflates, CRC32-verifies, and losslessly strips exact 20-byte WebP `RIFF/VP8 `
 * headers for small uncompressed/incompressible image batches.
 * @param {CompressedTermBankSource[]} sources
 * @param {Uint8Array|null} [targetBuffer=null]
 * @param {number} [targetOffset=0]
 * @param {Uint32Array|null} [blockIds=null]
 * @returns {Promise<{bytes: Uint8Array, modesAndLengths: Uint16Array, inflateMs: number, compressedBytes: number, uncompressedBytes: number, blockTemplateIds?: Uint32Array, blockTemplates?: Uint8Array}>}
 */
export async function validateAndPackCompressedZipMediaBatchWebpCompactWasm(sources, targetBuffer = null, targetOffset = 0, blockIds = null) {
    if (!Array.isArray(sources) || sources.length === 0) {
        throw new TypeError('Compressed ZIP media sources are empty');
    }
    if (sources.length > RAW_ZIP_BATCH_MAX_FILES) {
        throw new TermBankWasmResourceError('Compressed ZIP media batch exceeds its source count budget');
    }
    let compressedBytes = 0;
    let uncompressedBytes = 0;
    for (const [index, source] of sources.entries()) {
        if (!isCompressedTermBankSource(source)) {
            throw new TypeError(`Compressed ZIP media source ${index + 1} metadata is invalid`);
        }
        if (
            source.uncompressedSize <= 0 ||
            source.uncompressedSize > 16383 ||
            (source.compressionMethod === 8 && source.uncompressedSize > source.compressedSize)
        ) {
            throw new RangeError(`Compressed ZIP media source ${index + 1} is ineligible for compact WebP packing`);
        }
        compressedBytes += source.compressedSize;
        uncompressedBytes += source.uncompressedSize;
    }
    if (
        !Number.isSafeInteger(compressedBytes) || compressedBytes > MAX_WASM_MEDIA_BATCH_BYTES ||
        !Number.isSafeInteger(uncompressedBytes) || uncompressedBytes > MAX_WASM_MEDIA_BATCH_BYTES
    ) {
        throw new TermBankWasmResourceError('Compressed ZIP media batch exceeds its memory budget');
    }
    const wasm = await getMediaWasm();
    if (typeof wasm.pack_zip_media_batch_webp_compact !== 'function') {
        throw new Error('WASM compact WebP ZIP media packer is unavailable');
    }
    wasm.wasm_reset_heap();
    const sharedInput = getSharedMediaInputRange(sources, compressedBytes, wasm.memory.buffer);
    const inputLength = sharedInput === null ? compressedBytes : sharedInput.byteLength;
    const inputPtr = allocateWasmBuffer(wasm, inputLength, 'ZIP media input');
    const inputOffsetsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media input offset');
    const compressedLengthsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media compressed length');
    const uncompressedLengthsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media uncompressed length');
    const compressionMethodsPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media compression method');
    const signaturesPtr = allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media CRC');
    const outputPtr = allocateWasmBuffer(wasm, Math.max(1, uncompressedBytes), 'ZIP media compact output');
    const modesAndLengthsPtr = allocateWasmBuffer(wasm, sources.length * 2, 'ZIP media WebP modes');
    const useV5Compact = blockIds instanceof Uint32Array && blockIds.length >= sources.length && typeof wasm.compact_webp_block_headers_v5 === 'function';
    const blockIdsPtr = useV5Compact ? allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media v5 block IDs') : 0;
    const outBlockIdsPtr = useV5Compact ? allocateWasmBuffer(wasm, sources.length * 4, 'ZIP media v5 template IDs') : 0;
    const outTemplatesPtr = useV5Compact ? allocateWasmBuffer(wasm, sources.length * 48, 'ZIP media v5 templates') : 0;
    const outCompCountPtr = useV5Compact ? allocateWasmBuffer(wasm, 4, 'ZIP media v5 template count') : 0;
    const input = new Uint8Array(wasm.memory.buffer);
    const inputOffsets = new Uint32Array(wasm.memory.buffer, inputOffsetsPtr, sources.length);
    const compressedLengths = new Uint32Array(wasm.memory.buffer, compressedLengthsPtr, sources.length);
    const uncompressedLengths = new Uint32Array(wasm.memory.buffer, uncompressedLengthsPtr, sources.length);
    const compressionMethods = new Uint32Array(wasm.memory.buffer, compressionMethodsPtr, sources.length);
    const signatures = new Uint32Array(wasm.memory.buffer, signaturesPtr, sources.length);
    if (sharedInput !== null) { input.set(sharedInput, inputPtr); }
    let inputOffset = 0;
    for (let i = 0; i < sources.length; ++i) {
        const source = sources[i];
        if (sharedInput === null) {
            input.set(source.bytes, inputPtr + inputOffset);
            inputOffsets[i] = inputOffset;
        } else {
            inputOffsets[i] = source.bytes.byteOffset - sharedInput.byteOffset;
        }
        compressedLengths[i] = source.compressedSize;
        uncompressedLengths[i] = source.uncompressedSize;
        compressionMethods[i] = source.compressionMethod;
        signatures[i] = source.signature >>> 0;
        inputOffset += source.compressedSize;
    }
    if (useV5Compact && blockIds !== null) {
        new Uint32Array(wasm.memory.buffer, blockIdsPtr, sources.length).set(blockIds.subarray(0, sources.length));
    }
    const startedAt = safePerformance.now();
    let outputLength = wasm.pack_zip_media_batch_webp_compact(
        inputPtr,
        inputLength,
        inputOffsetsPtr,
        compressedLengthsPtr,
        uncompressedLengthsPtr,
        compressionMethodsPtr,
        signaturesPtr,
        sources.length,
        outputPtr,
        uncompressedBytes,
        modesAndLengthsPtr,
    );
    if (outputLength < 0) {
        throwCompressedZipMediaValidationError(outputLength);
    }
    if (outputLength > uncompressedBytes) {
        throw new Error('Compact WebP ZIP media batch returned an invalid byte length');
    }
    /** @type {Uint32Array|null} */
    let blockTemplateIds = null;
    /** @type {Uint8Array|null} */
    let blockTemplates = null;
    if (useV5Compact) {
        const compactedLength = /** @type {(...args: number[]) => number} */ (wasm.compact_webp_block_headers_v5)(
            outputPtr,
            outputLength,
            modesAndLengthsPtr,
            blockIdsPtr,
            sources.length,
            outBlockIdsPtr,
            outTemplatesPtr,
            outCompCountPtr,
        );
        if (compactedLength < 0 || compactedLength > outputLength) {
            throw new Error('Compact WebP v5 block header compaction failed');
        }
        outputLength = compactedLength;
        const compCount = new Uint32Array(wasm.memory.buffer, outCompCountPtr, 1)[0];
        if (compCount > 0) {
            blockTemplateIds = new Uint32Array(new Uint32Array(wasm.memory.buffer, outBlockIdsPtr, compCount));
            blockTemplates = new Uint8Array(new Uint8Array(wasm.memory.buffer, outTemplatesPtr, compCount * 48));
        }
    }
    const inflateMs = Math.max(0, safePerformance.now() - startedAt);
    const modesAndLengths = new Uint16Array(new Uint16Array(wasm.memory.buffer, modesAndLengthsPtr, sources.length));
    const wasmSlice = new Uint8Array(wasm.memory.buffer, outputPtr, outputLength);
    /** @type {Uint8Array} */
    let bytes;
    if (
        targetBuffer instanceof Uint8Array &&
        targetOffset >= 0 &&
        targetOffset + outputLength <= targetBuffer.byteLength
    ) {
        targetBuffer.set(wasmSlice, targetOffset);
        bytes = targetBuffer.subarray(targetOffset, targetOffset + outputLength);
    } else {
        bytes = new Uint8Array(new ArrayBuffer(outputLength));
        bytes.set(wasmSlice);
    }
    return {
        bytes,
        modesAndLengths,
        inflateMs,
        compressedBytes,
        uncompressedBytes,
        ...(blockTemplateIds !== null && blockTemplates !== null ? {blockTemplateIds, blockTemplates} : {}),
    };
}

/**
 * Validates raw ZIP local headers, CRC32-verifies, and losslessly strips exact
 * 20-byte WebP `RIFF/VP8 ` headers in a single WASM call over a raw ZIP span.
 * @param {{
 *   rawBytes: Uint8Array,
 *   baseOffset: number,
 *   offsets: Float64Array,
 *   compressedSizes: Uint32Array,
 *   uncompressedSizes: Uint32Array,
 *   compressionMethods: Uint8Array,
 *   signatures: Uint32Array,
 *   rawFilenamesData: Uint8Array,
 *   rawFilenameOffsets: Uint32Array,
 *   start: number,
 *   end: number,
 *   targetBuffer?: Uint8Array|null,
 *   targetOffset?: number,
 *   blockIds?: Uint32Array|null,
 * }} params
 * @returns {Promise<{status: 'fallback'|'retry-window'|'integrity-fallback'}|{status: 'ok', bytes: Uint8Array, modesAndLengths: Uint16Array, dataOffsets: Uint32Array, inflateMs: number, uncompressedBytes: number, blockTemplateIds?: Uint32Array, blockTemplates?: Uint8Array}>}
 */
export async function validateAndPackRawZipMediaBatchWebpCompactWasm(params) {
    const {
        rawBytes,
        baseOffset,
        offsets,
        compressedSizes,
        uncompressedSizes,
        compressionMethods,
        signatures,
        rawFilenamesData,
        rawFilenameOffsets,
        start,
        end,
        targetBuffer = null,
        targetOffset = 0,
        blockIds = null,
    } = params;
    const batchLen = end - start;
    if (batchLen <= 0 || batchLen > MEDIA_ZIP_BATCH_MAX_FILES || rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_WASM_RAW_ZIP_MEDIA_INPUT_BYTES) {
        return {status: 'fallback'};
    }
    let compressedBytes = 0;
    let uncompressedBytes = 0;
    let hasDeflate = false;
    for (let i = start; i < end; ++i) {
        const cSize = compressedSizes[i];
        const uSize = uncompressedSizes[i];
        const method = compressionMethods[i];
        if (uSize <= 0 || uSize > 16383 || (method === 8 && uSize > cSize)) {
            return {status: 'fallback'};
        }
        const relOff = offsets[i] - baseOffset;
        if (!Number.isSafeInteger(relOff) || relOff < 0 || relOff > 0xffffffff) {
            return {status: 'fallback'};
        }
        if (method === 8) { hasDeflate = true; }
        compressedBytes += cSize;
        uncompressedBytes += uSize;
    }
    if (
        !Number.isSafeInteger(compressedBytes) || compressedBytes > MAX_WASM_MEDIA_BATCH_BYTES ||
        !Number.isSafeInteger(uncompressedBytes) || uncompressedBytes > MAX_WASM_MEDIA_BATCH_BYTES
    ) {
        return {status: 'fallback'};
    }
    const fnBase = rawFilenameOffsets[start];
    const fnEnd = rawFilenameOffsets[end];
    const fnLen = fnEnd - fnBase;
    if (!Number.isSafeInteger(fnLen) || fnLen < 0 || fnEnd > rawFilenamesData.byteLength) {
        return {status: 'fallback'};
    }
    const wasm = await getMediaWasm();
    const useV5Compact = blockIds instanceof Uint32Array && end <= blockIds.length && typeof wasm.compact_webp_block_headers_v5 === 'function';
    const useFusedV5 = useV5Compact && typeof wasm.pack_raw_zip_media_batch_webp_compact_v5 === 'function';
    if (!useFusedV5 && typeof wasm.pack_raw_zip_media_batch_webp_compact !== 'function') {
        return {status: 'fallback'};
    }
    wasm.wasm_reset_heap();
    const rawPtr = allocateWasmBuffer(wasm, rawBytes.byteLength, 'raw ZIP media input');
    const headerOffsetsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP header offsets');
    const compressedLengthsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP compressed lengths');
    const uncompressedLengthsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP uncompressed lengths');
    const methodsPtr = allocateWasmBuffer(wasm, batchLen, 'raw ZIP compression methods');
    const signaturesPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP signatures');
    const fnPtr = allocateWasmBuffer(wasm, Math.max(1, fnLen), 'raw ZIP filenames');
    const fnOffsetsPtr = allocateWasmBuffer(wasm, (batchLen + 1) * 4, 'raw ZIP filename offsets');
    const outputPtr = allocateWasmBuffer(wasm, Math.max(1, uncompressedBytes), 'raw ZIP compact output');
    const modesAndLengthsPtr = allocateWasmBuffer(wasm, batchLen * 2, 'raw ZIP WebP modes');
    const dataOffsetsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP data offsets');
    const blockIdsPtr = useV5Compact ? allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP v5 block IDs') : 0;
    const outBlockIdsPtr = useV5Compact ? allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP v5 template IDs') : 0;
    const outTemplatesPtr = useV5Compact ? allocateWasmBuffer(wasm, batchLen * 48, 'raw ZIP v5 templates') : 0;
    const outCompCountPtr = useV5Compact ? allocateWasmBuffer(wasm, 4, 'raw ZIP v5 template count') : 0;
    const scratchBytes = useFusedV5 && hasDeflate ? Math.min(uncompressedBytes, 64 * 16384) : 1;
    const scratchPtr = useFusedV5 ? allocateWasmBuffer(wasm, scratchBytes, 'raw ZIP v5 inflate scratch') : 0;
    const memBytes = new Uint8Array(wasm.memory.buffer);
    memBytes.set(rawBytes, rawPtr);
    if (fnLen > 0) {
        memBytes.set(rawFilenamesData.subarray(fnBase, fnEnd), fnPtr);
    }
    const headerOffsetsView = new Uint32Array(wasm.memory.buffer, headerOffsetsPtr, batchLen);
    const fnOffsetsView = new Uint32Array(wasm.memory.buffer, fnOffsetsPtr, batchLen + 1);
    for (let k = 0; k < batchLen; ++k) {
        headerOffsetsView[k] = offsets[start + k] - baseOffset;
        fnOffsetsView[k] = rawFilenameOffsets[start + k] - fnBase;
    }
    fnOffsetsView[batchLen] = fnLen;
    new Uint32Array(wasm.memory.buffer, compressedLengthsPtr, batchLen).set(compressedSizes.subarray(start, end));
    new Uint32Array(wasm.memory.buffer, uncompressedLengthsPtr, batchLen).set(uncompressedSizes.subarray(start, end));
    new Uint8Array(wasm.memory.buffer, methodsPtr, batchLen).set(compressionMethods.subarray(start, end));
    new Uint32Array(wasm.memory.buffer, signaturesPtr, batchLen).set(signatures.subarray(start, end));
    if (useV5Compact) {
        new Uint32Array(wasm.memory.buffer, blockIdsPtr, batchLen).set(blockIds.subarray(start, end));
    }
    const startedAt = safePerformance.now();
    /** @type {Uint32Array|null} */
    let blockTemplateIds = null;
    /** @type {Uint8Array|null} */
    let blockTemplates = null;
    let outputLength = 0;
    if (useFusedV5) {
        outputLength = /** @type {(...args: number[]) => number} */ (wasm.pack_raw_zip_media_batch_webp_compact_v5)(
            rawPtr,
            rawBytes.byteLength,
            headerOffsetsPtr,
            compressedLengthsPtr,
            uncompressedLengthsPtr,
            methodsPtr,
            signaturesPtr,
            fnPtr,
            fnLen,
            fnOffsetsPtr,
            blockIdsPtr,
            batchLen,
            outputPtr,
            uncompressedBytes,
            scratchPtr,
            scratchBytes,
            modesAndLengthsPtr,
            dataOffsetsPtr,
            outBlockIdsPtr,
            outTemplatesPtr,
            outCompCountPtr,
        );
        if (outputLength === -10) { return {status: 'retry-window'}; }
        if (outputLength === -11 || outputLength === -12 || outputLength === -13) { return {status: 'integrity-fallback'}; }
        if (outputLength < 0) { throwCompressedZipMediaValidationError(outputLength); }
        if (outputLength > uncompressedBytes) {
            throw new Error('Compact WebP v5 raw ZIP media batch returned an invalid byte length');
        }
        const compCount = new Uint32Array(wasm.memory.buffer, outCompCountPtr, 1)[0];
        if (compCount > 0) {
            blockTemplateIds = new Uint32Array(new Uint32Array(wasm.memory.buffer, outBlockIdsPtr, compCount));
            blockTemplates = new Uint8Array(new Uint8Array(wasm.memory.buffer, outTemplatesPtr, compCount * 48));
        }
    } else {
        outputLength = /** @type {(...args: number[]) => number} */ (wasm.pack_raw_zip_media_batch_webp_compact)(
            rawPtr,
            rawBytes.byteLength,
            headerOffsetsPtr,
            compressedLengthsPtr,
            uncompressedLengthsPtr,
            methodsPtr,
            signaturesPtr,
            fnPtr,
            fnLen,
            fnOffsetsPtr,
            batchLen,
            outputPtr,
            uncompressedBytes,
            modesAndLengthsPtr,
            dataOffsetsPtr,
        );
        if (outputLength === -10) { return {status: 'retry-window'}; }
        if (outputLength === -11 || outputLength === -12 || outputLength === -13) { return {status: 'integrity-fallback'}; }
        if (outputLength < 0) { throwCompressedZipMediaValidationError(outputLength); }
        if (outputLength > uncompressedBytes) {
            throw new Error('Compact WebP raw ZIP media batch returned an invalid byte length');
        }
        if (useV5Compact) {
            const compactedLength = /** @type {(...args: number[]) => number} */ (wasm.compact_webp_block_headers_v5)(
                outputPtr,
                outputLength,
                modesAndLengthsPtr,
                blockIdsPtr,
                batchLen,
                outBlockIdsPtr,
                outTemplatesPtr,
                outCompCountPtr,
            );
            if (compactedLength < 0 || compactedLength > outputLength) {
                throw new Error('Compact WebP v5 block header compaction failed');
            }
            outputLength = compactedLength;
            const compCount = new Uint32Array(wasm.memory.buffer, outCompCountPtr, 1)[0];
            if (compCount > 0) {
                blockTemplateIds = new Uint32Array(new Uint32Array(wasm.memory.buffer, outBlockIdsPtr, compCount));
                blockTemplates = new Uint8Array(new Uint8Array(wasm.memory.buffer, outTemplatesPtr, compCount * 48));
            }
        }
    }
    const inflateMs = Math.max(0, safePerformance.now() - startedAt);
    const modesAndLengths = new Uint16Array(new Uint16Array(wasm.memory.buffer, modesAndLengthsPtr, batchLen));
    const dataOffsets = new Uint32Array(new Uint32Array(wasm.memory.buffer, dataOffsetsPtr, batchLen));
    const wasmSlice = new Uint8Array(wasm.memory.buffer, outputPtr, outputLength);
    /** @type {Uint8Array} */
    let bytes;
    if (
        targetBuffer instanceof Uint8Array &&
        targetOffset >= 0 &&
        targetOffset + outputLength <= targetBuffer.byteLength
    ) {
        targetBuffer.set(wasmSlice, targetOffset);
        bytes = targetBuffer.subarray(targetOffset, targetOffset + outputLength);
    } else {
        bytes = new Uint8Array(new ArrayBuffer(outputLength));
        bytes.set(wasmSlice);
    }
    return {
        status: 'ok',
        bytes,
        modesAndLengths,
        dataOffsets,
        inflateMs,
        uncompressedBytes,
        ...(blockTemplateIds !== null && blockTemplates !== null ? {blockTemplateIds, blockTemplates} : {}),
    };
}

/**
 * Validates raw ZIP local headers, CRC32-verifies, and compact-packs stored or
 * DEFLATE entries in a single WASM call over a raw ZIP span.
 * @param {{
 *   rawBytes: Uint8Array,
 *   baseOffset: number,
 *   offsets: Float64Array,
 *   compressedSizes: Uint32Array,
 *   uncompressedSizes: Uint32Array,
 *   compressionMethods: Uint8Array,
 *   signatures: Uint32Array,
 *   rawFilenamesData: Uint8Array,
 *   rawFilenameOffsets: Uint32Array,
 *   start: number,
 *   end: number,
 *   targetBuffer?: Uint8Array|null,
 *   targetOffset?: number,
 * }} params
 * @returns {Promise<{status: 'fallback'|'retry-window'|'integrity-fallback'}|{status: 'ok', bytes: Uint8Array, dataOffsets: Uint32Array, inflateMs: number, compactBytes: number, uncompressedBytes: number}>}
 */
export async function validateAndPackRawZipMediaBatchWasm(params) {
    const {
        rawBytes,
        baseOffset,
        offsets,
        compressedSizes,
        uncompressedSizes,
        compressionMethods,
        signatures,
        rawFilenamesData,
        rawFilenameOffsets,
        start,
        end,
        targetBuffer = null,
        targetOffset = 0,
    } = params;
    const batchLen = end - start;
    if (batchLen <= 0 || batchLen > MEDIA_ZIP_BATCH_MAX_FILES || rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_WASM_RAW_ZIP_MEDIA_INPUT_BYTES) {
        return {status: 'fallback'};
    }
    let compressedBytes = 0;
    let uncompressedBytes = 0;
    let compactBytes = 0;
    let maxScratchBytes = 0;
    for (let i = start; i < end; ++i) {
        const cSize = compressedSizes[i];
        const uSize = uncompressedSizes[i];
        const method = compressionMethods[i];
        const relOff = offsets[i] - baseOffset;
        if (!Number.isSafeInteger(relOff) || relOff < 0 || relOff > 0xffffffff) {
            return {status: 'fallback'};
        }
        compressedBytes += cSize;
        uncompressedBytes += uSize;
        compactBytes += method === 8 ? Math.min(cSize, uSize) : uSize;
        if (method === 8 && cSize < uSize && uSize > maxScratchBytes) {
            maxScratchBytes = uSize;
        }
    }
    if (
        !Number.isSafeInteger(compressedBytes) || compressedBytes > MAX_WASM_MEDIA_BATCH_BYTES ||
        !Number.isSafeInteger(uncompressedBytes) || uncompressedBytes > MAX_WASM_MEDIA_BATCH_BYTES ||
        !Number.isSafeInteger(compactBytes) || compactBytes > MAX_WASM_MEDIA_BATCH_BYTES
    ) {
        return {status: 'fallback'};
    }
    const fnBase = rawFilenameOffsets[start];
    const fnEnd = rawFilenameOffsets[end];
    const fnLen = fnEnd - fnBase;
    if (!Number.isSafeInteger(fnLen) || fnLen < 0 || fnEnd > rawFilenamesData.byteLength) {
        return {status: 'fallback'};
    }
    const wasm = await getMediaWasm();
    if (typeof wasm.pack_raw_zip_media_batch !== 'function') {
        return {status: 'fallback'};
    }
    wasm.wasm_reset_heap();
    const rawPtr = allocateWasmBuffer(wasm, rawBytes.byteLength, 'raw ZIP media input');
    const headerOffsetsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP header offsets');
    const compressedLengthsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP compressed lengths');
    const uncompressedLengthsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP uncompressed lengths');
    const methodsPtr = allocateWasmBuffer(wasm, batchLen, 'raw ZIP compression methods');
    const signaturesPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP signatures');
    const fnPtr = allocateWasmBuffer(wasm, Math.max(1, fnLen), 'raw ZIP filenames');
    const fnOffsetsPtr = allocateWasmBuffer(wasm, (batchLen + 1) * 4, 'raw ZIP filename offsets');
    const outputPtr = allocateWasmBuffer(wasm, Math.max(1, compactBytes), 'raw ZIP compact output');
    const scratchPtr = maxScratchBytes > 0 ? allocateWasmBuffer(wasm, maxScratchBytes, 'raw ZIP scratch') : 0;
    const dataOffsetsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP data offsets');
    const memBytes = new Uint8Array(wasm.memory.buffer);
    memBytes.set(rawBytes, rawPtr);
    if (fnLen > 0) {
        memBytes.set(rawFilenamesData.subarray(fnBase, fnEnd), fnPtr);
    }
    const headerOffsetsView = new Uint32Array(wasm.memory.buffer, headerOffsetsPtr, batchLen);
    const fnOffsetsView = new Uint32Array(wasm.memory.buffer, fnOffsetsPtr, batchLen + 1);
    for (let k = 0; k < batchLen; ++k) {
        headerOffsetsView[k] = offsets[start + k] - baseOffset;
        fnOffsetsView[k] = rawFilenameOffsets[start + k] - fnBase;
    }
    fnOffsetsView[batchLen] = fnLen;
    new Uint32Array(wasm.memory.buffer, compressedLengthsPtr, batchLen).set(compressedSizes.subarray(start, end));
    new Uint32Array(wasm.memory.buffer, uncompressedLengthsPtr, batchLen).set(uncompressedSizes.subarray(start, end));
    new Uint8Array(wasm.memory.buffer, methodsPtr, batchLen).set(compressionMethods.subarray(start, end));
    new Uint32Array(wasm.memory.buffer, signaturesPtr, batchLen).set(signatures.subarray(start, end));
    const startedAt = safePerformance.now();
    const outputLength = wasm.pack_raw_zip_media_batch(
        rawPtr,
        rawBytes.byteLength,
        headerOffsetsPtr,
        compressedLengthsPtr,
        uncompressedLengthsPtr,
        methodsPtr,
        signaturesPtr,
        fnPtr,
        fnLen,
        fnOffsetsPtr,
        batchLen,
        outputPtr,
        compactBytes,
        scratchPtr,
        maxScratchBytes,
        dataOffsetsPtr,
    );
    const inflateMs = Math.max(0, safePerformance.now() - startedAt);
    if (outputLength === -10) { return {status: 'retry-window'}; }
    if (outputLength === -11 || outputLength === -12 || outputLength === -13) { return {status: 'integrity-fallback'}; }
    if (outputLength < 0) { throwCompressedZipMediaValidationError(outputLength); }
    if (outputLength !== compactBytes) {
        throw new Error('Compact raw ZIP media batch returned an invalid byte length');
    }
    const dataOffsets = new Uint32Array(new Uint32Array(wasm.memory.buffer, dataOffsetsPtr, batchLen));
    const wasmSlice = new Uint8Array(wasm.memory.buffer, outputPtr, outputLength);
    /** @type {Uint8Array} */
    let bytes;
    if (
        targetBuffer instanceof Uint8Array &&
        targetOffset >= 0 &&
        targetOffset + outputLength <= targetBuffer.byteLength
    ) {
        targetBuffer.set(wasmSlice, targetOffset);
        bytes = targetBuffer.subarray(targetOffset, targetOffset + outputLength);
    } else {
        bytes = new Uint8Array(new ArrayBuffer(outputLength));
        bytes.set(wasmSlice);
    }
    return {status: 'ok', bytes, dataOffsets, inflateMs, compactBytes, uncompressedBytes};
}

/**
 * Validates raw ZIP local headers, filenames, and CRC32 over stored or DEFLATE
 * entries in a single WASM call without repacking output payloads (for v3 path
 * archives that stream raw archive bytes directly).
 * @param {{
 *   rawBytes: Uint8Array,
 *   baseOffset: number,
 *   offsets: Float64Array,
 *   compressedSizes: Uint32Array,
 *   uncompressedSizes: Uint32Array,
 *   compressionMethods: Uint8Array,
 *   signatures: Uint32Array,
 *   rawFilenamesData: Uint8Array,
 *   rawFilenameOffsets: Uint32Array,
 *   start: number,
 *   end: number,
 * }} params
 * @returns {Promise<{status: 'fallback'|'retry-window'|'integrity-fallback'}|{status: 'ok', dataOffsets: Uint32Array, inflateMs: number}>}
 */
export async function validateRawZipMediaBatchWasm(params) {
    const {
        rawBytes,
        baseOffset,
        offsets,
        compressedSizes,
        uncompressedSizes,
        compressionMethods,
        signatures,
        rawFilenamesData,
        rawFilenameOffsets,
        start,
        end,
    } = params;
    const batchLen = end - start;
    if (batchLen <= 0 || batchLen > MEDIA_ZIP_BATCH_MAX_FILES || rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_WASM_RAW_ZIP_MEDIA_INPUT_BYTES) {
        return {status: 'fallback'};
    }
    let maxDeflateUncompressed = 0;
    for (let i = start; i < end; ++i) {
        const relOff = offsets[i] - baseOffset;
        if (!Number.isSafeInteger(relOff) || relOff < 0 || relOff > 0xffffffff) {
            return {status: 'fallback'};
        }
        const uSize = uncompressedSizes[i];
        if (compressionMethods[i] === 8 && uSize > maxDeflateUncompressed) {
            maxDeflateUncompressed = uSize;
        }
    }
    if (!Number.isSafeInteger(maxDeflateUncompressed) || maxDeflateUncompressed > MAX_WASM_MEDIA_BATCH_BYTES) {
        return {status: 'fallback'};
    }
    const fnBase = rawFilenameOffsets[start];
    const fnEnd = rawFilenameOffsets[end];
    const fnLen = fnEnd - fnBase;
    if (!Number.isSafeInteger(fnLen) || fnLen < 0 || fnEnd > rawFilenamesData.byteLength) {
        return {status: 'fallback'};
    }
    const wasm = await getMediaWasm();
    if (typeof wasm.validate_raw_zip_media_batch !== 'function') {
        return {status: 'fallback'};
    }
    wasm.wasm_reset_heap();
    const rawPtr = allocateWasmBuffer(wasm, rawBytes.byteLength, 'raw ZIP media validate input');
    const headerOffsetsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP validate header offsets');
    const compressedLengthsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP validate compressed lengths');
    const uncompressedLengthsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP validate uncompressed lengths');
    const methodsPtr = allocateWasmBuffer(wasm, batchLen, 'raw ZIP validate methods');
    const signaturesPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP validate signatures');
    const fnPtr = allocateWasmBuffer(wasm, Math.max(1, fnLen), 'raw ZIP validate filenames');
    const fnOffsetsPtr = allocateWasmBuffer(wasm, (batchLen + 1) * 4, 'raw ZIP validate filename offsets');
    const scratchBytes = Math.max(1, maxDeflateUncompressed);
    const scratchPtr = allocateWasmBuffer(wasm, scratchBytes, 'raw ZIP validate inflate scratch');
    const dataOffsetsPtr = allocateWasmBuffer(wasm, batchLen * 4, 'raw ZIP validate data offsets');
    const memBytes = new Uint8Array(wasm.memory.buffer);
    memBytes.set(rawBytes, rawPtr);
    if (fnLen > 0) {
        memBytes.set(rawFilenamesData.subarray(fnBase, fnEnd), fnPtr);
    }
    const headerOffsetsView = new Uint32Array(wasm.memory.buffer, headerOffsetsPtr, batchLen);
    const fnOffsetsView = new Uint32Array(wasm.memory.buffer, fnOffsetsPtr, batchLen + 1);
    for (let k = 0; k < batchLen; ++k) {
        headerOffsetsView[k] = offsets[start + k] - baseOffset;
        fnOffsetsView[k] = rawFilenameOffsets[start + k] - fnBase;
    }
    fnOffsetsView[batchLen] = fnLen;
    new Uint32Array(wasm.memory.buffer, compressedLengthsPtr, batchLen).set(compressedSizes.subarray(start, end));
    new Uint32Array(wasm.memory.buffer, uncompressedLengthsPtr, batchLen).set(uncompressedSizes.subarray(start, end));
    new Uint8Array(wasm.memory.buffer, methodsPtr, batchLen).set(compressionMethods.subarray(start, end));
    new Uint32Array(wasm.memory.buffer, signaturesPtr, batchLen).set(signatures.subarray(start, end));
    const startedAt = safePerformance.now();
    const status = wasm.validate_raw_zip_media_batch(
        rawPtr,
        rawBytes.byteLength,
        headerOffsetsPtr,
        compressedLengthsPtr,
        uncompressedLengthsPtr,
        methodsPtr,
        signaturesPtr,
        fnPtr,
        fnLen,
        fnOffsetsPtr,
        batchLen,
        scratchPtr,
        scratchBytes,
        dataOffsetsPtr,
    );
    const inflateMs = Math.max(0, safePerformance.now() - startedAt);
    if (status === -10) { return {status: 'retry-window'}; }
    if (status === -11 || status === -12 || status === -13) { return {status: 'integrity-fallback'}; }
    if (status < 0) { throwCompressedZipMediaValidationError(status); }
    const dataOffsets = new Uint32Array(new Uint32Array(wasm.memory.buffer, dataOffsetsPtr, batchLen));
    return {status: 'ok', dataOffsets, inflateMs};
}
