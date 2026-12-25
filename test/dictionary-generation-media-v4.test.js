/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {deflateRawSync} from 'node:zlib';
import {beforeAll, describe, expect, test} from 'vitest';
import {
    computeGenerationMediaCrc,
    createGenerationMediaCompactIndexWriter,
    DictionaryGenerationMediaStore,
    encodeGenerationMediaDescriptor,
    isGenerationMediaDescriptor,
    restrictGenerationMediaIndex,
} from '../ext/js/dictionary/dictionary-generation-media-store.js';
import {
    setTermBankWasmModule,
    validateAndPackCompressedZipMediaBatchWebpCompactWasm,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';

/**
 * Creates a synthetic WebP `RIFF/VP8 ` buffer.
 * @param {number} vp8PayloadLength
 * @param {boolean} [includeSyncCode]
 * @returns {Uint8Array}
 */
function makeWebpVp8(vp8PayloadLength, includeSyncCode = true) {
    const pad = vp8PayloadLength & 1;
    const total = 20 + vp8PayloadLength + pad;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46464952, true); // RIFF
    dv.setUint32(4, total - 8, true);
    dv.setUint32(8, 0x50424557, true); // WEBP
    dv.setUint32(12, 0x20385056, true); // VP8
    dv.setUint32(16, vp8PayloadLength, true);
    for (let i = 0; i < vp8PayloadLength; ++i) {
        out[20 + i] = (i * 31 + 7) & 0xff;
    }
    if (includeSyncCode && vp8PayloadLength >= 6) {
        out[23] = 0x9d;
        out[24] = 0x01;
        out[25] = 0x2a;
    }
    return out;
}

/**
 * Creates an in-memory OPFS root backing DictionaryGenerationMediaStore.
 * @returns {FileSystemDirectoryHandle}
 */
function createMemoryOpfsRoot() {
    /** @type {Map<string, Uint8Array>} */
    const files = new Map();
    const dir = /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
        getDirectoryHandle: async (/** @type {string} */ _name, /** @type {{create?: boolean}} */ _opts) => dir,
        getFileHandle: async (/** @type {string} */ name, /** @type {{create?: boolean}} */ opts) => {
            if (!files.has(name)) {
                if (opts?.create !== true) {
                    const err = new Error('Not found');
                    err.name = 'NotFoundError';
                    throw err;
                }
                files.set(name, new Uint8Array(0));
            }
            return {
                getFile: async () => new File([(files.get(name) ?? new Uint8Array(0))], name),
                createWritable: async () => {
                    let next = new Uint8Array(files.get(name) ?? new Uint8Array(0));
                    return {
                        write: async (/** @type {{position?: number, data: Blob|Uint8Array}|Blob|Uint8Array} */ chunk) => {
                            const isObj = typeof chunk === 'object' && chunk !== null && 'data' in chunk;
                            const pos = isObj ? (chunk.position ?? 0) : 0;
                            const data = isObj ? chunk.data : chunk;
                            const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
                            if (pos + bytes.byteLength > next.byteLength) {
                                const grown = new Uint8Array(pos + bytes.byteLength);
                                grown.set(next);
                                next = grown;
                            }
                            next.set(bytes, pos);
                        },
                        truncate: async (/** @type {number} */ size) => {
                            const grown = new Uint8Array(size);
                            grown.set(next.subarray(0, Math.min(size, next.byteLength)));
                            next = grown;
                        },
                        close: async () => { files.set(name, next); },
                        abort: async () => {},
                    };
                },
            };
        },
        removeEntry: async (/** @type {string} */ name) => { files.delete(name); },
    }));
    return dir;
}

describe('Generation media v4 compact block index & WebP header elision', () => {
    beforeAll(async () => {
        setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))));
    });

    test('WASM packer strips even/odd WebP headers losslessly, passes raw bytes, and rejects bad CRC', async () => {
        const evenWebp = makeWebpVp8(40);
        const oddWebp = makeWebpVp8(41);
        const noSyncWebp = makeWebpVp8(32, false);
        const nonWebp = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        const deflatedOdd = new Uint8Array(deflateRawSync(oddWebp));
        const methodOdd = deflatedOdd.byteLength >= oddWebp.byteLength ? 0 : 8;
        const bytesOdd = methodOdd === 0 ? oddWebp : deflatedOdd;

        const packed = await validateAndPackCompressedZipMediaBatchWebpCompactWasm([
            {bytes: evenWebp, compressionMethod: 0, compressedSize: evenWebp.byteLength, uncompressedSize: evenWebp.byteLength, signature: computeGenerationMediaCrc(evenWebp)},
            {bytes: bytesOdd, compressionMethod: methodOdd, compressedSize: bytesOdd.byteLength, uncompressedSize: oddWebp.byteLength, signature: computeGenerationMediaCrc(oddWebp)},
            {bytes: noSyncWebp, compressionMethod: 0, compressedSize: noSyncWebp.byteLength, uncompressedSize: noSyncWebp.byteLength, signature: computeGenerationMediaCrc(noSyncWebp)},
            {bytes: nonWebp, compressionMethod: 0, compressedSize: nonWebp.byteLength, uncompressedSize: nonWebp.byteLength, signature: computeGenerationMediaCrc(nonWebp)},
        ]);

        expect([...packed.modesAndLengths].map((ml) => [ml >>> 14, ml & 0x3fff])).toEqual([
            [1, 37],
            [2, 38],
            [0, noSyncWebp.byteLength],
            [0, 10],
        ]);
        expect(packed.bytes.byteLength).toBe(37 + 38 + noSyncWebp.byteLength + 10);

        await expect(validateAndPackCompressedZipMediaBatchWebpCompactWasm([
            {bytes: evenWebp, compressionMethod: 0, compressedSize: evenWebp.byteLength, uncompressedSize: evenWebp.byteLength, signature: (computeGenerationMediaCrc(evenWebp) ^ 1) >>> 0},
        ])).rejects.toThrow(/CRC/i);
    });

    test('round-trips v4 across multiple 64-slot blocks, sparse IDs, restriction, and CRC rejection', async () => {
        const items = [
            {id: 1, webp: makeWebpVp8(32), mode: 1},
            {id: 2, webp: makeWebpVp8(33), mode: 2},
            {id: 4, webp: Uint8Array.from([9, 8, 7, 6, 5]), mode: 0},
        ];
        for (let id = 5; id <= 64; ++id) {
            const vp8Len = 24 + (id % 5);
            items.push({id, webp: makeWebpVp8(vp8Len), mode: (vp8Len & 1) === 0 ? 1 : 2});
        }
        items.push({id: 66, webp: makeWebpVp8(45), mode: 2});
        const writer = createGenerationMediaCompactIndexWriter(items.length, (i) => `img/cc${items[i].id}.webp`);
        expect(writer).not.toBeNull();
        if (writer === null) { return; }

        const payloads = [];
        let cursor = 0;
        for (let i = 0; i < items.length; ++i) {
            const {id, webp, mode} = items[i];
            let stored;
            if (mode === 0) {
                stored = webp;
            } else {
                const vp8Len = webp.byteLength - 20 - (mode === 2 ? 1 : 0);
                stored = new Uint8Array(vp8Len - 3);
                stored.set(webp.subarray(20, 23), 0);
                stored.set(webp.subarray(26, 20 + vp8Len), 3);
            }
            const ok = writer.write(i, `img/cc${id}.webp`, cursor, stored.byteLength, webp.byteLength, 0, computeGenerationMediaCrc(webp), mode);
            expect(ok).toBe(true);
            payloads.push(stored);
            cursor += stored.byteLength;
        }
        const plan = writer.finish(cursor);
        expect(plan).not.toBeNull();
        if (plan === null) { return; }
        expect(isGenerationMediaDescriptor(plan.descriptor)).toBe(true);
        expect(plan.descriptor.version).toBe(4);
        expect(encodeGenerationMediaDescriptor(plan.descriptor)).toContain('[4,"img/cc",".webp",1,66,64,');

        // Restricting drops id=1 while preserving cumulative offsets for id=2 and id=4 in block 0.
        const restricted = restrictGenerationMediaIndex(plan, items.slice(1).map((x) => `img/cc${x.id}.webp`));
        expect(restricted).not.toBeNull();
        if (restricted === null) { return; }

        const blob = new Blob(payloads);
        const generationId = '12345678-1234-4123-8123-123456789abc';
        const store = new DictionaryGenerationMediaStore();
        const root = createMemoryOpfsRoot();
        Reflect.set(store, '_getRoot', async () => root);

        await store.write(generationId, blob, restricted);
        expect(await store.read(generationId, restricted.descriptor, 'img/cc1.webp')).toBeNull();
        expect(await store.read(generationId, restricted.descriptor, 'img/cc3.webp')).toBeNull();

        for (const item of items.slice(1)) {
            const read = await store.read(generationId, restricted.descriptor, `img/cc${item.id}.webp`);
            expect(read).not.toBeNull();
            if (read === null) { return; }
            expect(new Uint8Array(read.content)).toEqual(item.webp);
            expect(read.outputLength).toBe(item.webp.byteLength);
            expect(read.method).toBe(0);
            expect(read.signature).toBe(computeGenerationMediaCrc(item.webp));
        }

        // Flip one byte in block 0 of the persisted index and verify checksum rejection.
        const dir = await root.getDirectoryHandle('manabitan-dictionary-media-v1', {create: false});
        const handle = await dir.getFileHandle(`${generationId}.bin`, {create: false});
        const corrupted = new Uint8Array(await (await handle.getFile()).arrayBuffer());
        corrupted[512 + 12] ^= 0xff;
        const w = await handle.createWritable();
        await w.write({type: 'write', position: 0, data: corrupted});
        await w.close();
        store.clearReadSnapshots();
        await expect(store.read(generationId, restricted.descriptor, 'img/cc2.webp')).rejects.toThrow(/checksum/i);
    });
});
