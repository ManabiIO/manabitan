/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {deflateRawSync} from 'node:zlib';
import {beforeAll, describe, expect, test} from 'vitest';
import {
    computeGenerationMediaCrc,
    createGenerationMediaV5IndexWriter,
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
 * Creates a synthetic WebP `RIFF/VP8 ` buffer with predictable low-entropy
 * intra-frame header bytes so v5 block templates save > 48 bytes.
 * @param {number} vp8PayloadLength
 * @param {number} variant
 * @param {boolean} [randomHeader]
 * @returns {Uint8Array}
 */
function makeWebpVp8(vp8PayloadLength, variant, randomHeader = false) {
    const pad = vp8PayloadLength & 1;
    const total = 20 + vp8PayloadLength + pad;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46464952, true); // RIFF
    dv.setUint32(4, total - 8, true);
    dv.setUint32(8, 0x50424557, true); // WEBP
    dv.setUint32(12, 0x20385056, true); // VP8
    dv.setUint32(16, vp8PayloadLength, true);
    if (randomHeader) {
        let state = (variant * 2654435761 + 12345) >>> 0;
        for (let i = 0; i < vp8PayloadLength; ++i) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            out[20 + i] = state >>> 24;
        }
    } else {
        out[20] = 0x10 | ((variant & 7) << 5);
        out[21] = variant & 0x3f;
        out[22] = 0x00;
        out[26] = 0x53; // width 83
        out[27] = 0x00;
        out[28] = 0x64; // height 100
        out[29] = 0x00;
        out[30] = 0x3e;
        out[31] = 0xed;
        out[32] = 0x60 | (variant & 0x0f);
        for (let i = 33; i < 20 + vp8PayloadLength; ++i) {
            out[i] = (i * 17 + variant * 29) & 0xff;
        }
    }
    if (vp8PayloadLength >= 6) {
        out[23] = 0x9d;
        out[24] = 0x01;
        out[25] = 0x2a;
    }
    return out;
}

/**
 * Creates an in-memory OPFS root backing DictionaryGenerationMediaStore.
 * @returns {{dir: FileSystemDirectoryHandle, files: Map<string, Uint8Array>}}
 */
function createMemoryOpfsRoot() {
    /** @type {Map<string, Uint8Array>} */
    const files = new Map();
    const dir = /** @type {FileSystemDirectoryHandle} */ (/** @type {unknown} */ ({
        getDirectoryHandle: async () => dir,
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
    return {dir, files};
}

describe('Generation media v5 block template compaction', () => {
    beforeAll(async () => {
        setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))));
    });

    test('round-trips templated even/odd WebP, mixed raw entries, and falls back on unprofitable or short groups', async () => {
        /** @type {Uint8Array[]} */
        const originals = [];
        /** @type {string[]} */
        const paths = [];
        /** @type {number[]} */
        const blockIds = [];
        // Block 0 (IDs 1..64): 63 compressible WebPs (even + odd) + 1 raw non-WebP (at index 10).
        for (let i = 0; i < 64; ++i) {
            if (i === 10) {
                originals.push(Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1]));
            } else {
                originals.push(makeWebpVp8((i & 1) === 0 ? 80 : 81, i, false));
            }
            paths.push(`img/cc${i + 1}.webp`);
            blockIds.push(0);
        }
        // Block 1 (IDs 65..128): 64 random headers -> unprofitable -> must NOT compact.
        for (let i = 0; i < 64; ++i) {
            originals.push(makeWebpVp8(64, i + 100, true));
            paths.push(`img/cc${65 + i}.webp`);
            blockIds.push(1);
        }
        // Block 2 (IDs 129..192): 64 short VP8 (< 25B v4 payload) -> must NOT compact.
        for (let i = 0; i < 64; ++i) {
            originals.push(makeWebpVp8(20, i, false));
            paths.push(`img/cc${129 + i}.webp`);
            blockIds.push(2);
        }
        // Block 3 (IDs 193..194): only 2 compressible entries -> must NOT compact.
        for (let i = 0; i < 2; ++i) {
            originals.push(makeWebpVp8(64, i, false));
            paths.push(`img/cc${193 + i}.webp`);
            blockIds.push(3);
        }

        const sources = originals.map((bytes, idx) => {
            if (idx === 1) {
                const def = new Uint8Array(deflateRawSync(bytes));
                if (def.byteLength < bytes.byteLength) {
                    return {bytes: def, compressionMethod: /** @type {8} */ (8), compressedSize: def.byteLength, uncompressedSize: bytes.byteLength, signature: computeGenerationMediaCrc(bytes)};
                }
            }
            return {bytes, compressionMethod: /** @type {0} */ (0), compressedSize: bytes.byteLength, uncompressedSize: bytes.byteLength, signature: computeGenerationMediaCrc(bytes)};
        });
        const packed = await validateAndPackCompressedZipMediaBatchWebpCompactWasm(
            sources,
            null,
            0,
            Uint32Array.from(blockIds),
        );
        expect(packed.blockTemplateIds).toEqual(new Uint32Array([0]));
        expect(packed.blockTemplates?.byteLength).toBe(48);

        const writer = createGenerationMediaV5IndexWriter(paths.length, (i) => paths[i]);
        expect(writer).not.toBeNull();
        if (writer === null) { return; }
        if (packed.blockTemplateIds && packed.blockTemplates) {
            expect(writer.setBlockTemplate(packed.blockTemplateIds[0], packed.blockTemplates)).toBe(true);
        }
        let cursor = 0;
        for (let i = 0; i < paths.length; ++i) {
            const ml = packed.modesAndLengths[i];
            const mode = ml >>> 14;
            const len = ml & 0x3fff;
            expect(writer.write(i, paths[i], cursor, len, originals[i].byteLength, 0, sources[i].signature, mode)).toBe(true);
            cursor += len;
        }
        const plan = writer.finish(packed.bytes.byteLength);
        expect(plan).not.toBeNull();
        if (plan === null) { return; }
        expect(plan.descriptor.version).toBe(5);
        expect(isGenerationMediaDescriptor(plan.descriptor)).toBe(true);
        expect(encodeGenerationMediaDescriptor(plan.descriptor)).toContain('[5,');

        // Confirm v5 saved real payload bytes vs v4 (23/24B elision only).
        let v4Total = 0;
        for (let idx = 0; idx < originals.length; ++idx) {
            const buf = originals[idx];
            if (idx === 10) {
                v4Total += buf.byteLength;
                continue;
            }
            const vp8Len = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(16, true);
            v4Total += buf.byteLength - ((vp8Len & 1) === 1 ? 24 : 23);
        }
        expect(plan.descriptor.dataBytes).toBeLessThan(v4Total);

        // Write and read back every single entry bit-identically via DictionaryGenerationMediaStore.
        const {dir, files} = createMemoryOpfsRoot();
        const prevNav = globalThis.navigator;
        Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {storage: {getDirectory: async () => dir}}});
        try {
            const store = new DictionaryGenerationMediaStore();
            const genId = '11111111-2222-4333-8444-555555555555';
            await store.write(genId, new Blob([packed.bytes]), plan);
            for (let i = 0; i < paths.length; ++i) {
                const got = await store.read(genId, plan.descriptor, paths[i]);
                expect(got).not.toBeNull();
                expect(new Uint8Array(/** @type {{content: ArrayBuffer}} */ (got).content)).toEqual(originals[i]);
            }

            // restrictGenerationMediaIndex returns the original index by reference
            // when all occupied slots are kept even with sparse holes (count < slotCount).
            const holeyPaths = ['img/cc1.webp', 'img/cc2.webp', 'img/cc3.webp', 'img/cc5.webp'];
            const holeyWriter = createGenerationMediaV5IndexWriter(holeyPaths.length, (i) => holeyPaths[i]);
            expect(holeyWriter).not.toBeNull();
            if (holeyWriter !== null) {
                let off = 0;
                for (let i = 0; i < holeyPaths.length; ++i) {
                    const raw = Uint8Array.from([i + 1, i + 2, i + 3, i + 4]);
                    expect(holeyWriter.write(i, holeyPaths[i], off, raw.byteLength, raw.byteLength, 0, computeGenerationMediaCrc(raw), 0)).toBe(true);
                    off += raw.byteLength;
                }
                const holeyPlan = holeyWriter.finish(off);
                expect(holeyPlan).not.toBeNull();
                if (holeyPlan !== null) {
                    expect(holeyPlan.descriptor.count).toBe(4);
                    expect(holeyPlan.descriptor.slotCount).toBe(5);
                    const keptAll = restrictGenerationMediaIndex(holeyPlan, holeyPaths);
                    expect(keptAll).not.toBeNull();
                    expect(keptAll?.index).toBe(holeyPlan.index);
                    expect(keptAll?.descriptor.count).toBe(4);
                }
            }

            // restrictGenerationMediaIndex drops excluded slots while keeping remaining v5 readback intact.
            const keptPaths = [paths[0], paths[5], paths[10]];
            const restricted = restrictGenerationMediaIndex(plan, keptPaths);
            expect(restricted).not.toBeNull();
            if (restricted !== null) {
                const genId2 = '22222222-3333-4444-8555-666666666666';
                await store.write(genId2, new Blob([packed.bytes]), restricted);
                expect(await store.read(genId2, restricted.descriptor, paths[1])).toBeNull();
                const got0 = await store.read(genId2, restricted.descriptor, paths[0]);
                expect(new Uint8Array(/** @type {{content: ArrayBuffer}} */ (got0).content)).toEqual(originals[0]);
                const got5 = await store.read(genId2, restricted.descriptor, paths[5]);
                expect(new Uint8Array(/** @type {{content: ArrayBuffer}} */ (got5).content)).toEqual(originals[5]);
            }

            // Corrupting a template byte must fail block CRC verification.
            const fileName = `${genId}.bin`;
            const storedFile = Uint8Array.from(files.get(fileName) ?? new Uint8Array(0));
            storedFile[512 + 12] ^= 1;
            files.set(fileName, storedFile);
            const store2 = new DictionaryGenerationMediaStore();
            await expect(store2.read(genId, plan.descriptor, paths[0])).rejects.toThrow(/checksum/);
        } finally {
            Object.defineProperty(globalThis, 'navigator', {configurable: true, value: prevNav});
        }
    });
});
