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

import {isGenerationMediaDescriptor} from './dictionary-generation-media-store.js';

const TIMEOUT_MS = 60_000;
const CHECK_CANCEL_MS = 50;

/** @typedef {Omit<NonNullable<Awaited<ReturnType<typeof import('./source-zip-media-pack.js').preparePackedSourceZipMedia>>>, 'blob'|'records'>} SpeculativeSourceMediaMetrics */
/** @typedef {{kind?: 'generation', blob: Blob|null, plan: import('./dictionary-generation-media-store.js').GenerationMediaIndex, metrics: SpeculativeSourceMediaMetrics}} SpeculativeGenerationSourceMedia */
/** @typedef {{kind: 'external', blob: Blob, filenames: string[], packedOffsets: Float64Array, packedLengths: Uint32Array, uncompressedLengths: Uint32Array, compressionMethods: Uint8Array, metrics: SpeculativeSourceMediaMetrics}} SpeculativeExternalSourceMedia */
/** @typedef {SpeculativeGenerationSourceMedia|SpeculativeExternalSourceMedia} SpeculativeSourceMedia */
/** @typedef {{count: number, metadata: Uint32Array<ArrayBuffer>, filenames: Uint8Array<ArrayBuffer>}} CompactDenseZipDirectory */

/**
 * The worker only reads the immutable ZIP. It cannot publish or write to OPFS.
 * @param {Blob} archive
 * @param {() => boolean} isCancelled
 * @param {(geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number) => void} [onPayloadRange]
 * @param {CompactDenseZipDirectory|null} [compactDirectory]
 * @param {boolean} [allowExternalMedia=false]
 * @param {boolean} [allowGenerationMedia=true]
 * @param {boolean} [allowPathGenerationMedia]
 * @param {WebAssembly.Module|null} [wasmModule=null]
 * @param {{onGeometryReady?: (geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry) => void, onDirectPayloadRange?: (geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, offset: number, size: number, expectedTotalBytes?: number) => void}|null} [directCallbacks=null]
 * @returns {{result: Promise<SpeculativeSourceMedia|null>, cancel: () => void, boost: () => void, attachDirectWritePort: (port: MessagePort, payloadOffset: number, maxDataBytes: number, geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry) => boolean}|null}
 */
export function startSourceZipMediaPreparation(archive, isCancelled, onPayloadRange, compactDirectory = null, allowExternalMedia = false, allowGenerationMedia = true, allowPathGenerationMedia = allowGenerationMedia && (compactDirectory !== null || allowExternalMedia), wasmModule = null, directCallbacks = null) {
    if (typeof Worker !== 'function') { return null; }
    /** @type {Worker} */
    let worker;
    try {
        worker = new Worker(new URL('source-zip-media-preparation-worker.js', import.meta.url), {type: 'module'});
    } catch (_) {
        return null;
    }
    /** @type {(result: SpeculativeSourceMedia|null) => void} */
    let resolveResult = () => {};
    /** @type {Promise<SpeculativeSourceMedia|null>} */
    const result = new Promise((resolve) => { resolveResult = resolve; });
    /** @type {MessagePort|null} */
    let boostPort = null;
    let boosted = false;
    let settled = false;
    const timeout = setTimeout(() => finish(null), TIMEOUT_MS);
    const cancelCheck = setInterval(() => {
        try {
            if (isCancelled()) { finish(null); }
        } catch (_) {
            finish(null);
        }
    }, CHECK_CANCEL_MS);
    /** @param {SpeculativeSourceMedia|null} value */
    function finish(value) {
        if (settled) { return; }
        settled = true;
        clearTimeout(timeout);
        clearInterval(cancelCheck);
        if (boostPort !== null) {
            try { boostPort.close(); } catch (_) { /* ignore */ }
            boostPort = null;
        }
        worker.terminate();
        resolveResult(value);
    }
    /** Signals the preparation worker that the main term-bank loop finished and extra cores can scale media validation. */
    function boost() {
        if (settled || boosted || boostPort === null) { return; }
        boosted = true;
        try {
            boostPort.postMessage({type: 'boost'});
        } catch (_) {
            // Worker already closed or terminated.
        }
    }
    /**
     * Transfers a dedicated MessagePort so validated Uint8Array media ranges can
     * bypass the main thread and go straight to the OPFS I/O worker.
     * @param {MessagePort} port
     * @param {number} payloadOffset
     * @param {number} maxDataBytes
     * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
     * @returns {boolean}
     */
    function attachDirectWritePort(port, payloadOffset, maxDataBytes, geometry) {
        if (settled || boostPort === null) {
            try { port.close(); } catch (_) { /* ignore */ }
            return false;
        }
        try {
            boostPort.postMessage({type: 'direct-write-port', port, payloadOffset, maxDataBytes, geometry}, [port]);
            return true;
        } catch (_error) {
            try { port.close(); } catch (_closeError) { /* ignore */ }
            return false;
        }
    }
    /** @param {MessagePort} port */
    function listenOnBoostPort(port) {
        if (typeof directCallbacks?.onGeometryReady !== 'function') { return; }
        port.addEventListener('message', (event) => {
            if (settled) { return; }
            const raw = /** @type {unknown} */ (event.data);
            if (raw === null || typeof raw !== 'object') { return; }
            if (Reflect.get(raw, 'type') !== 'geometry-ready') { return; }
            const geometry = /** @type {unknown} */ (Reflect.get(raw, 'geometry'));
            if (geometry === null || typeof geometry !== 'object') { return; }
            try {
                directCallbacks.onGeometryReady?.(
                    /** @type {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} */ (geometry),
                );
            } catch (_) {
                // Early staging failure falls back to ordinary range staging.
            }
        });
        port.start?.();
    }
    worker.onmessage = (event) => {
        const data = /** @type {unknown} */ (event.data);
        if (data === null || typeof data !== 'object') {
            finish(null);
            return;
        }
        const message = /** @type {{type?: unknown, value?: unknown, geometry?: unknown, offset?: unknown, size?: unknown, blob?: unknown, bytes?: unknown, expectedTotalBytes?: unknown}} */ (data);
        if (message.type === 'payload-range-direct') {
            const expectedTotalBytes = typeof message.expectedTotalBytes === 'number' && Number.isSafeInteger(message.expectedTotalBytes) && message.expectedTotalBytes > 0 ?
                message.expectedTotalBytes :
                void 0;
            if (
                typeof message.offset === 'number' && Number.isSafeInteger(message.offset) && message.offset >= 0 &&
                typeof message.size === 'number' && Number.isSafeInteger(message.size) && message.size > 0 &&
                typeof directCallbacks?.onDirectPayloadRange === 'function'
            ) {
                try {
                    directCallbacks.onDirectPayloadRange(
                        /** @type {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} */ (message.geometry),
                        message.offset,
                        message.size,
                        expectedTotalBytes,
                    );
                } catch (_) {
                    // Range validation failure is recorded by the callback owner.
                }
            }
            return;
        }
        if (message.type === 'payload-range') {
            const payload = message.bytes instanceof Uint8Array ? message.bytes : (message.blob instanceof Blob ? message.blob : null);
            const expectedTotalBytes = typeof message.expectedTotalBytes === 'number' && Number.isSafeInteger(message.expectedTotalBytes) && message.expectedTotalBytes > 0 ?
                message.expectedTotalBytes :
                void 0;
            if (
                typeof message.offset === 'number' && Number.isSafeInteger(message.offset) && message.offset >= 0 &&
                payload !== null && typeof onPayloadRange === 'function'
            ) {
                try {
                    onPayloadRange(
                        /** @type {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} */ (message.geometry),
                        message.offset,
                        payload,
                        expectedTotalBytes,
                    );
                } catch (_) {
                    // A staging failure does not bypass ZIP validation or the ordinary media fallback.
                }
            }
            return;
        }
        if (message.type === 'external-result') {
            if (!allowExternalMedia) {
                finish(null);
                return;
            }
            const raw = /** @type {SpeculativeExternalSourceMedia|null} */ (
                message.value !== null && typeof message.value === 'object' ? message.value : null
            );
            const valid = (
                raw !== null &&
                raw.blob instanceof Blob &&
                Array.isArray(raw.filenames) &&
                raw.packedOffsets instanceof Float64Array &&
                raw.packedLengths instanceof Uint32Array &&
                raw.uncompressedLengths instanceof Uint32Array &&
                raw.compressionMethods instanceof Uint8Array &&
                raw.filenames.length === raw.packedOffsets.length &&
                raw.filenames.length === raw.packedLengths.length &&
                raw.filenames.length === raw.uncompressedLengths.length &&
                raw.filenames.length === raw.compressionMethods.length &&
                typeof raw.metrics === 'object' && raw.metrics !== null
            );
            finish(valid ?
                {
                    kind: 'external',
                    blob: raw.blob,
                    filenames: raw.filenames,
                    packedOffsets: raw.packedOffsets,
                    packedLengths: raw.packedLengths,
                    uncompressedLengths: raw.uncompressedLengths,
                    compressionMethods: raw.compressionMethods,
                    metrics: raw.metrics,
                } :
                null);
            return;
        }
        if (!allowGenerationMedia) {
            finish(null);
            return;
        }
        const value = /** @type {SpeculativeGenerationSourceMedia|null} */ (message.type === 'result' ? message.value : data);
        const valid = value !== null && (value.blob === null || value.blob instanceof Blob) && value.plan?.index instanceof Uint8Array &&
        isGenerationMediaDescriptor(value.plan.descriptor) &&
        (value.blob === null || value.plan.descriptor.dataBytes === value.blob.size) &&
        typeof value.metrics === 'object' && value.metrics !== null;
        finish(valid ? value : null);
    };
    worker.onerror = (event) => {
        event.preventDefault();
        finish(null);
    };
    worker.onmessageerror = () => finish(null);
    try {
        const usePathGenerationMedia = allowGenerationMedia && allowPathGenerationMedia;
        if (compactDirectory !== null) {
            const boostChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
            if (boostChannel !== null) {
                boostPort = boostChannel.port1;
                listenOnBoostPort(boostPort);
            }
            /** @type {Transferable[]} */
            const transfer = [compactDirectory.metadata.buffer, compactDirectory.filenames.buffer];
            if (boostChannel !== null) { transfer.push(boostChannel.port2); }
            worker.postMessage(
                {
                    archive,
                    compactDirectory,
                    ...(allowExternalMedia ? {allowExternalMedia: true} : {}),
                    ...(!allowGenerationMedia ? {allowGenerationMedia: false} : {}),
                    ...(usePathGenerationMedia ? {allowPathGenerationMedia: true} : {}),
                    ...(wasmModule instanceof WebAssembly.Module ? {wasmModule} : {}),
                    ...(boostChannel !== null ? {boostPort: boostChannel.port2} : {}),
                },
                transfer,
            );
        } else if (allowExternalMedia || !allowGenerationMedia || usePathGenerationMedia || wasmModule instanceof WebAssembly.Module) {
            const boostChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
            if (boostChannel !== null) {
                boostPort = boostChannel.port1;
                listenOnBoostPort(boostPort);
            }
            /** @type {Transferable[]} */
            const transfer = boostChannel !== null ? [boostChannel.port2] : [];
            worker.postMessage(
                {
                    archive,
                    ...(allowExternalMedia ? {allowExternalMedia: true} : {}),
                    ...(!allowGenerationMedia ? {allowGenerationMedia: false} : {}),
                    ...(usePathGenerationMedia ? {allowPathGenerationMedia: true} : {}),
                    ...(wasmModule instanceof WebAssembly.Module ? {wasmModule} : {}),
                    ...(boostChannel !== null ? {boostPort: boostChannel.port2} : {}),
                },
                transfer,
            );
        } else {
            worker.postMessage(archive);
        }
    } catch (_) {
        finish(null);
    }
    return {result, cancel: () => finish(null), boost, attachDirectWritePort};
}
