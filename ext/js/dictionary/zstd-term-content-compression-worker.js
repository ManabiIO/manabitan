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

Reflect.set(globalThis, '__manabitanTermContentCompressionWorker', true);

const modulePromise = /** @type {Promise<typeof import('./zstd-term-content.js')>} */ (
    import('./zstd-term-content.js')
);
/* eslint-disable @stylistic/semi */
// Observe an early import failure while waiting for the initialization message.
// The original promise retains its rejection for the initialization response.
void modulePromise.catch(() => {})
/** @type {Promise<void>|null} */
let initialization = null
self.addEventListener('message', (event) => {
    const rawData = /** @type {unknown} */ (event.data)
    const data = /** @type {{type?: unknown, role?: unknown, module?: unknown, dictionary?: unknown}|null} */ (rawData)
    if (data?.type === 'initialize') {
        if (initialization !== null) { return }
        initialization = (async () => {
            if (!(data.module instanceof WebAssembly.Module)) {
                throw new TypeError('Compression worker module is invalid')
            }
            if (!(data.dictionary instanceof Uint8Array) || !(data.dictionary.buffer instanceof ArrayBuffer) || data.dictionary.byteLength === 0) {
                throw new TypeError('Compression worker dictionary is invalid')
            }
            const {initializeTermContentZstd} = await modulePromise
            await initializeTermContentZstd(
                {module: data.module, dictionary: data.dictionary},
                {prewarmWorkers: true, initializeDecoder: data.role === 'decode', initializeEncoder: data.role !== 'decode'},
            )
        })()
        void initialization.then(
            () => { self.postMessage({type: 'ready'}) },
            (error) => { self.postMessage({type: 'initialization-error', error: `${error}`}) },
        )
        return
    }
    if (data?.type === 'decompress') {
        void decompressContent(event)
        return
    }
    if (data?.type === 'decompressBatch') {
        void decompressContentBatch(event)
        return
    }
    void compressContent(event)
})
/* eslint-enable @stylistic/semi */

/** @param {MessageEvent} event */
async function decompressContentBatch(event) {
    const rawData = /** @type {unknown} */ (event.data);
    const data = /** @type {{id?: unknown, items?: unknown}} */ (rawData);
    const id = typeof data?.id === 'number' ? data.id : -1;
    try {
        // eslint-disable-next-line @stylistic/semi
        if (initialization === null) { throw new Error('Compression worker is not initialized') }
        const {decompressEnvelopedTermContentZstd, decompressTermContentZstd} = await modulePromise;
        await initialization;
        if (!Array.isArray(data.items)) {
            throw new TypeError('Decompression batch worker input is not an array');
        }
        /** @type {Array<Record<string, unknown>>} */
        const results = new Array(data.items.length);
        /** @type {Transferable[]} */
        const transfer = [];
        for (let i = 0; i < data.items.length; ++i) {
            const item = /** @type {{content?: unknown, dictName?: unknown, verifyEnvelope?: unknown, defaultHeapSize?: unknown, maxOutputSize?: unknown, codecSource?: unknown}} */ (/** @type {unknown[]} */ (data.items)[i]);
            try {
                if (!(item?.content instanceof Uint8Array)) {
                    throw new TypeError('Decompression worker input is not a Uint8Array');
                }
                const dictName = typeof item.dictName === 'string' ? item.dictName : null;
                /** @type {{defaultHeapSize?: number, maxOutputSize?: number, codecSource?: 'immutable-layout'}} */
                const options = {};
                if (typeof item.defaultHeapSize === 'number') { options.defaultHeapSize = item.defaultHeapSize; }
                if (typeof item.maxOutputSize === 'number') { options.maxOutputSize = item.maxOutputSize; }
                if (item.codecSource === 'immutable-layout') { options.codecSource = 'immutable-layout'; }
                const decodedBytes = item.verifyEnvelope === true ?
                    decompressEnvelopedTermContentZstd(item.content, dictName, options) :
                    decompressTermContentZstd(item.content, dictName, options);
                const decoded = (
                    decodedBytes.buffer instanceof ArrayBuffer &&
                    decodedBytes.byteOffset === 0 &&
                    decodedBytes.byteLength === decodedBytes.buffer.byteLength
                ) ?
                    decodedBytes.buffer :
                    Uint8Array.from(decodedBytes).buffer;
                transfer.push(decoded);
                results[i] = {decoded};
            } catch (error) {
                const envelopeError = error instanceof Error ? /** @type {unknown} */ (Reflect.get(error, 'envelopeError')) : void 0;
                /** @type {Record<string, unknown>} */
                const payload = {error: `${error}`, errorName: error instanceof Error ? error.name : ''};
                if (typeof envelopeError === 'string') {
                    payload.envelopeError = envelopeError;
                    if (envelopeError === 'checksum-mismatch' && error instanceof Error) {
                        payload.expectedHash1 = Reflect.get(error, 'expectedHash1');
                        payload.expectedHash2 = Reflect.get(error, 'expectedHash2');
                        payload.actualHash1 = Reflect.get(error, 'actualHash1');
                        payload.actualHash2 = Reflect.get(error, 'actualHash2');
                    }
                }
                results[i] = payload;
            }
        }
        self.postMessage({id, results}, transfer);
    } catch (error) {
        self.postMessage({id, error: `${error}`, errorName: error instanceof Error ? error.name : ''});
    }
}

/** @param {MessageEvent} event */
async function decompressContent(event) {
    const rawData = /** @type {unknown} */ (event.data);
    const data = /** @type {{id?: unknown, content?: unknown, dictName?: unknown, verifyEnvelope?: unknown, defaultHeapSize?: unknown, maxOutputSize?: unknown, codecSource?: unknown}} */ (rawData);
    const id = typeof data?.id === 'number' ? data.id : -1;
    try {
        // eslint-disable-next-line @stylistic/semi
        if (initialization === null) { throw new Error('Compression worker is not initialized') }
        const {decompressEnvelopedTermContentZstd, decompressTermContentZstd} = await modulePromise;
        await initialization;
        if (!(data.content instanceof Uint8Array)) {
            throw new TypeError('Decompression worker input is not a Uint8Array');
        }
        const dictName = typeof data.dictName === 'string' ? data.dictName : null;
        /** @type {{defaultHeapSize?: number, maxOutputSize?: number, codecSource?: 'immutable-layout'}} */
        const options = {};
        if (typeof data.defaultHeapSize === 'number') { options.defaultHeapSize = data.defaultHeapSize; }
        if (typeof data.maxOutputSize === 'number') { options.maxOutputSize = data.maxOutputSize; }
        if (data.codecSource === 'immutable-layout') { options.codecSource = 'immutable-layout'; }
        const decodedBytes = data.verifyEnvelope === true ?
            decompressEnvelopedTermContentZstd(data.content, dictName, options) :
            decompressTermContentZstd(data.content, dictName, options);
        const decoded = (
            decodedBytes.buffer instanceof ArrayBuffer &&
            decodedBytes.byteOffset === 0 &&
            decodedBytes.byteLength === decodedBytes.buffer.byteLength
        ) ?
            decodedBytes.buffer :
            Uint8Array.from(decodedBytes).buffer;
        self.postMessage({id, decoded}, [decoded]);
    } catch (error) {
        const envelopeError = error instanceof Error ? /** @type {unknown} */ (Reflect.get(error, 'envelopeError')) : void 0;
        /** @type {Record<string, unknown>} */
        const payload = {id, error: `${error}`, errorName: error instanceof Error ? error.name : ''};
        if (typeof envelopeError === 'string') {
            payload.envelopeError = envelopeError;
            if (envelopeError === 'checksum-mismatch' && error instanceof Error) {
                payload.expectedHash1 = Reflect.get(error, 'expectedHash1');
                payload.expectedHash2 = Reflect.get(error, 'expectedHash2');
                payload.actualHash1 = Reflect.get(error, 'actualHash1');
                payload.actualHash2 = Reflect.get(error, 'actualHash2');
            }
        }
        self.postMessage(payload);
    }
}

/** @param {MessageEvent} event */
async function compressContent(event) {
    const rawData = /** @type {unknown} */ (event.data);
    const data = /** @type {{id?: unknown, content?: unknown, source?: unknown, sourceOffsets?: unknown, sourceLengths?: unknown, contentBytes?: unknown, blockLengths?: unknown, dictName?: unknown, wrap?: unknown, notifySourceConsumed?: unknown, compressionExperiments?: import('dictionary-importer').ImportExperiments}} */ (rawData);
    const id = typeof data?.id === 'number' ? data.id : -1;
    let sourceConsumed = false;
    try {
        // eslint-disable-next-line @stylistic/semi
        if (initialization === null) { throw new Error('Compression worker is not initialized') }
        const {
            compressTermContentZstd,
            compressWrappedTermContentZstd,
            finishWrappedTermContentZstdSpans,
            finishWrappedTermContentZstdSpansBatch,
            prepareWrappedTermContentZstdSpans,
            prepareWrappedTermContentZstdSpansBatch,
        } = await modulePromise;
        await initialization;
        const dictName = typeof data.dictName === 'string' ? data.dictName : null;
        const options = data.compressionExperiments ?? {};
        if (
            data.source instanceof Uint8Array &&
            data.sourceOffsets instanceof Uint32Array &&
            data.sourceLengths instanceof Uint32Array &&
            data.blockLengths instanceof Uint32Array
        ) {
            if (data.wrap !== true) { throw new TypeError('Batched span compression requires a wrapped output'); }
            if (data.sourceOffsets.length !== data.sourceLengths.length || data.blockLengths.length === 0) {
                throw new RangeError('Compression worker batched span input is invalid');
            }
            const prepared = prepareWrappedTermContentZstdSpansBatch(
                data.source,
                data.sourceOffsets,
                data.sourceLengths,
                data.blockLengths,
                dictName,
                options,
            );
            sourceConsumed = true;
            if (data.notifySourceConsumed !== false) { self.postMessage({type: 'source-consumed', id}); }
            const {bytes, blockCompressedLengths, envelopeMs} = finishWrappedTermContentZstdSpansBatch(prepared);
            const compressed = (
                bytes.buffer instanceof ArrayBuffer &&
                bytes.byteOffset === 0 &&
                bytes.byteLength === bytes.buffer.byteLength
            ) ?
                bytes.buffer :
                Uint8Array.from(bytes).buffer;
            self.postMessage({id, compressed, blockCompressedLengths, envelopeMs}, [compressed, blockCompressedLengths.buffer]);
            return;
        }
        /** @type {{bytes: Uint8Array, envelopeMs: number}} */
        let result;
        if (
            data.source instanceof Uint8Array &&
            data.sourceOffsets instanceof Uint32Array &&
            data.sourceLengths instanceof Uint32Array
        ) {
            if (data.wrap !== true) { throw new TypeError('Span compression requires a wrapped output'); }
            if (
                typeof data.contentBytes !== 'number' ||
                !Number.isSafeInteger(data.contentBytes) ||
                data.contentBytes < 0 ||
                data.sourceOffsets.length !== data.sourceLengths.length
            ) {
                throw new RangeError('Compression worker span input is invalid');
            }
            const prepared = prepareWrappedTermContentZstdSpans(
                data.source,
                data.sourceOffsets,
                data.sourceLengths,
                data.contentBytes,
                dictName,
                options,
            );
            sourceConsumed = true;
            if (data.notifySourceConsumed !== false) { self.postMessage({type: 'source-consumed', id}); }
            result = finishWrappedTermContentZstdSpans(prepared);
        } else {
            if (!(data.content instanceof Uint8Array)) {
                throw new TypeError('Compression worker input is not a Uint8Array');
            }
            result = data.wrap === true ?
                compressWrappedTermContentZstd(data.content, dictName, options) :
                {bytes: compressTermContentZstd(data.content, dictName), envelopeMs: 0};
        }
        const {bytes, envelopeMs} = result;
        const compressed = (
            bytes.buffer instanceof ArrayBuffer &&
            bytes.byteOffset === 0 &&
            bytes.byteLength === bytes.buffer.byteLength
        ) ?
            bytes.buffer :
            Uint8Array.from(bytes).buffer;
        self.postMessage({id, compressed, envelopeMs}, [compressed]);
    } catch (error) {
        self.postMessage({id, error: `${error}`, sourceConsumed});
    }
}
