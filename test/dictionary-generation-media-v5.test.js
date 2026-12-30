/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {deflateRawSync} from 'node:zlib';
import {beforeAll, describe, expect, test} from 'vitest';
import {
    computeGenerationMediaCrc,
    createGenerationMediaPathIndexWriter,
    createGenerationMediaV5IndexWriter,
    createIncrementalGenerationMediaRestrictor,
    DictionaryGenerationMediaStore,
    encodeGenerationMediaDescriptor,
    isGenerationMediaDescriptor,
    restrictGenerationMediaIndex,
} from '../ext/js/dictionary/dictionary-generation-media-store.js';
import {
    setTermBankWasmModule,
    validateAndPackCompressedZipMediaBatchWebpCompactWasm,
    validateAndPackRawZipMediaBatchWebpCompactWasm,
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

    test('fused raw v5 WASM matches two-pass v5 output/templates and rawFilenames writers match string writers bit-for-bit', async () => {
        const enc = new TextEncoder();
        /** @type {Uint8Array[]} */
        const originals = [];
        /** @type {string[]} */
        const paths = [];
        /** @type {number[]} */
        const blockIds = [];
        for (let i = 0; i < 64; ++i) {
            originals.push(i === 10 ? Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1]) : makeWebpVp8((i & 1) === 0 ? 80 : 81, i, false));
            paths.push(`img/cc${i + 1}.webp`);
            blockIds.push(0);
        }
        for (let i = 0; i < 64; ++i) {
            originals.push(makeWebpVp8(64, i + 100, true));
            paths.push(`img/cc${65 + i}.webp`);
            blockIds.push(1);
        }
        for (let i = 0; i < 64; ++i) {
            originals.push(makeWebpVp8(20, i, false));
            paths.push(`img/cc${129 + i}.webp`);
            blockIds.push(2);
        }
        for (let i = 0; i < 2; ++i) {
            originals.push(makeWebpVp8(64, i, false));
            paths.push(`img/cc${193 + i}.webp`);
            blockIds.push(3);
        }
        const count = paths.length;
        const offsets = new Float64Array(count);
        const compressedSizes = new Uint32Array(count);
        const uncompressedSizes = new Uint32Array(count);
        const compressionMethods = new Uint8Array(count);
        const signatures = new Uint32Array(count);
        const rawFilenameOffsets = new Uint32Array(count + 1);
        /** @type {Uint8Array[]} */
        const rawNameParts = [];
        /** @type {Uint8Array[]} */
        const rawZipParts = [];
        /** @type {Array<{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number}>} */
        const twoPassSources = [];
        let cursor = 0;
        let nameCursor = 0;
        for (let i = 0; i < count; ++i) {
            const orig = originals[i];
            const crc = computeGenerationMediaCrc(orig);
            let body = orig;
            let method = /** @type {0|8} */ (0);
            if (i === 1 || i === 15) {
                const def = new Uint8Array(deflateRawSync(orig));
                if (def.byteLength < orig.byteLength) {
                    body = def;
                    method = 8;
                }
            }
            const nameBytes = enc.encode(paths[i]);
            rawNameParts.push(nameBytes);
            rawFilenameOffsets[i] = nameCursor;
            nameCursor += nameBytes.byteLength;
            const localHdr = new Uint8Array(30 + nameBytes.byteLength);
            const dv = new DataView(localHdr.buffer);
            dv.setUint32(0, 0x04034b50, true);
            dv.setUint16(8, method, true);
            dv.setUint32(18, body.byteLength, true);
            dv.setUint16(26, nameBytes.byteLength, true);
            localHdr.set(nameBytes, 30);
            offsets[i] = cursor;
            compressedSizes[i] = body.byteLength;
            uncompressedSizes[i] = orig.byteLength;
            compressionMethods[i] = method;
            signatures[i] = crc;
            rawZipParts.push(localHdr, body);
            cursor += localHdr.byteLength + body.byteLength;
            twoPassSources.push({bytes: body, compressionMethod: method, compressedSize: body.byteLength, uncompressedSize: orig.byteLength, signature: crc});
        }
        rawFilenameOffsets[count] = nameCursor;
        const rawFilenamesData = new Uint8Array(nameCursor);
        for (let i = 0; i < count; ++i) { rawFilenamesData.set(rawNameParts[i], rawFilenameOffsets[i]); }
        const rawBytes = new Uint8Array(cursor);
        let zOff = 0;
        for (const p of rawZipParts) {
            rawBytes.set(p, zOff);
            zOff += p.byteLength;
        }
        const blockIdArr = Uint32Array.from(blockIds);
        const twoPass = await validateAndPackCompressedZipMediaBatchWebpCompactWasm(twoPassSources, null, 0, blockIdArr);
        const fused = await validateAndPackRawZipMediaBatchWebpCompactWasm({
            rawBytes,
            baseOffset: 0,
            offsets,
            compressedSizes,
            uncompressedSizes,
            compressionMethods,
            signatures,
            rawFilenamesData,
            rawFilenameOffsets,
            start: 0,
            end: count,
            blockIds: blockIdArr,
        });
        expect(fused.status).toBe('ok');
        if (fused.status !== 'ok') { return; }
        expect(fused.bytes).toEqual(twoPass.bytes);
        expect(fused.modesAndLengths).toEqual(twoPass.modesAndLengths);
        expect(fused.blockTemplateIds).toEqual(twoPass.blockTemplateIds);
        expect(fused.blockTemplates).toEqual(twoPass.blockTemplates);

        // Corrupted CRC must throw identically on the fused path.
        const badSigs = Uint32Array.from(signatures);
        badSigs[12] ^= 1;
        await expect(validateAndPackRawZipMediaBatchWebpCompactWasm({
            rawBytes,
            baseOffset: 0,
            offsets,
            compressedSizes,
            uncompressedSizes,
            compressionMethods,
            signatures: badSigs,
            rawFilenamesData,
            rawFilenameOffsets,
            start: 0,
            end: count,
            blockIds: blockIdArr,
        })).rejects.toThrow();

        // rawFilenames + writeTrustedIndex produces bit-identical v5 and v3 indexes.
        const strV5 = createGenerationMediaV5IndexWriter(count, (i) => paths[i]);
        const rawV5 = createGenerationMediaV5IndexWriter(count, (i) => paths[i], {data: rawFilenamesData, offsets: rawFilenameOffsets});
        expect(strV5).not.toBeNull();
        expect(rawV5).not.toBeNull();
        if (strV5 !== null && rawV5 !== null) {
            if (fused.blockTemplateIds && fused.blockTemplates) {
                expect(strV5.setBlockTemplate(fused.blockTemplateIds[0], fused.blockTemplates)).toBe(true);
                expect(rawV5.setBlockTemplate(fused.blockTemplateIds[0], fused.blockTemplates)).toBe(true);
            }
            let pos = 0;
            for (let i = 0; i < count; ++i) {
                const ml = fused.modesAndLengths[i];
                const mode = ml >>> 14;
                const len = ml & 0x3fff;
                expect(strV5.write(i, paths[i], pos, len, originals[i].byteLength, 0, signatures[i], mode)).toBe(true);
                expect(rawV5.writeTrustedIndex(i, pos, len, originals[i].byteLength, 0, signatures[i], mode)).toBe(true);
                pos += len;
            }
            expect(rawV5.finish(pos)?.index).toEqual(strV5.finish(pos)?.index);
        }

        const strV3 = createGenerationMediaPathIndexWriter(count, (i) => paths[i]);
        const rawV3 = createGenerationMediaPathIndexWriter(count, (i) => paths[i], {data: rawFilenamesData, offsets: rawFilenameOffsets});
        expect(strV3).not.toBeNull();
        expect(rawV3).not.toBeNull();
        if (strV3 !== null && rawV3 !== null) {
            let pos = 0;
            for (let i = 0; i < count; ++i) {
                expect(strV3.write(i, paths[i], pos, compressedSizes[i], originals[i].byteLength, compressionMethods[i], signatures[i])).toBe(true);
                expect(rawV3.writeTrustedIndex(i, pos, compressedSizes[i], originals[i].byteLength, compressionMethods[i], signatures[i])).toBe(true);
                pos += compressedSizes[i];
            }
            expect(rawV3.finish(pos)?.index).toEqual(strV3.finish(pos)?.index);
        }
    });

    test('v5 stageRanges accepts out-of-order direct range reports while rejecting overlaps and gaps', async () => {
        const paths = ['img/cc1.webp', 'img/cc2.webp'];
        const first = Uint8Array.from([1, 2, 3, 4]);
        const second = Uint8Array.from([5, 6, 7, 8, 9]);
        const writer = createGenerationMediaV5IndexWriter(paths.length, (i) => paths[i]);
        expect(writer).not.toBeNull();
        if (writer === null) { return; }
        expect(writer.write(0, paths[0], 0, first.byteLength, first.byteLength, 0, computeGenerationMediaCrc(first), 0)).toBe(true);
        expect(writer.write(1, paths[1], first.byteLength, second.byteLength, second.byteLength, 0, computeGenerationMediaCrc(second), 0)).toBe(true);
        const plan = writer.finish(first.byteLength + second.byteLength);
        expect(plan).not.toBeNull();
        if (plan === null) { return; }
        const geometry = {
            version: /** @type {const} */ (5),
            prefix: plan.descriptor.prefix,
            suffix: plan.descriptor.suffix,
            firstId: plan.descriptor.firstId,
            slotCount: plan.descriptor.slotCount,
            count: plan.descriptor.count,
        };
        const {dir} = createMemoryOpfsRoot();
        const prevNav = globalThis.navigator;
        Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {storage: {getDirectory: async () => dir}}});
        try {
            const store = new DictionaryGenerationMediaStore();
            // Out-of-order direct range reports without expectedTotalBytes succeed and seal cleanly.
            const staged = store.stageRanges('33333333-4444-4555-8666-777777777777', geometry);
            const directPort = staged.acquireDirectWritePort();
            expect(directPort).not.toBeNull();
            if (directPort !== null) {
                directPort.port.postMessage({type: 'writeAt', offset: directPort.payloadOffset + first.byteLength, chunk: second});
                staged.recordDirectRange(first.byteLength, second.byteLength);
                directPort.port.postMessage({type: 'writeAt', offset: directPort.payloadOffset, chunk: first});
                staged.recordDirectRange(0, first.byteLength);
                directPort.port.close();
            }
            staged.select(plan);
            await staged.promise;
            expect(new Uint8Array(/** @type {{content: ArrayBuffer}} */ (await store.read('33333333-4444-4555-8666-777777777777', plan.descriptor, paths[0])).content)).toEqual(first);
            expect(new Uint8Array(/** @type {{content: ArrayBuffer}} */ (await store.read('33333333-4444-4555-8666-777777777777', plan.descriptor, paths[1])).content)).toEqual(second);

            // Overlapping ranges are still rejected immediately.
            const overlap = store.stageRanges('44444444-5555-4666-8777-888888888888', geometry);
            overlap.recordDirectRange(first.byteLength, second.byteLength);
            expect(() => overlap.recordDirectRange(first.byteLength - 1, 2)).toThrow('Invalid generation media source range');
            overlap.cancel();
            await overlap.promise.catch(() => {});

            // Gapped ranges are still rejected at seal time.
            const gapped = store.stageRanges('55555555-6666-4777-8888-999999999999', geometry);
            const gappedPort = gapped.acquireDirectWritePort();
            if (gappedPort !== null) {
                gappedPort.port.postMessage({type: 'writeAt', offset: gappedPort.payloadOffset + first.byteLength, chunk: second});
                gapped.recordDirectRange(first.byteLength, second.byteLength);
                gappedPort.port.close();
            }
            gapped.select(plan);
            await expect(gapped.promise).rejects.toThrow('Generation media source ranges do not match the validated span');
        } finally {
            Object.defineProperty(globalThis, 'navigator', {configurable: true, value: prevNav});
        }
    });

    test('createIncrementalGenerationMediaRestrictor matches restrictGenerationMediaIndex for v5 full, subset, duplicate, and invalid inputs', () => {
        /** @type {string[]} */
        const paths = [];
        for (let id = 1; id <= 64; ++id) {
            if (id !== 3) { paths.push(`img/cc${id}.webp`); }
        }
        paths.push('img/cc65.webp');
        const writer = createGenerationMediaV5IndexWriter(paths.length, (i) => paths[i]);
        expect(writer).not.toBeNull();
        if (writer === null) { return; }
        let off = 0;
        for (let i = 0; i < paths.length; ++i) {
            const raw = Uint8Array.from([i + 1, i + 2, i + 3, i + 4, i + 5]);
            expect(writer.write(i, paths[i], off, raw.byteLength, raw.byteLength, 0, computeGenerationMediaCrc(raw), 0)).toBe(true);
            off += raw.byteLength;
        }
        const plan = writer.finish(off);
        expect(plan).not.toBeNull();
        if (plan === null) { return; }
        const geometry = writer.geometry();

        // Full set (with sparse hole at ID 3): returns original index by reference.
        const fullInc = createIncrementalGenerationMediaRestrictor(geometry, true);
        expect(fullInc).not.toBeNull();
        expect(fullInc?.addPaths(paths.slice(0, 30))).toBe(true);
        expect(fullInc?.addPaths([...paths.slice(30), 'img/cc2.webp'])).toBe(true);
        const fullResult = fullInc?.finalize(plan) ?? null;
        const fullRef = restrictGenerationMediaIndex(plan, [...paths, 'img/cc2.webp'], true);
        expect(fullResult).toEqual(fullRef);
        expect(fullResult?.index).toBe(plan.index);

        // Subset: bit-identical index bytes & descriptor (dropped slots + recomputed block CRCs).
        const subPaths = ['img/cc1.webp', 'img/cc65.webp'];
        const subInc = createIncrementalGenerationMediaRestrictor(geometry, false);
        expect(subInc?.addPaths(['img/cc1.webp'])).toBe(true);
        expect(subInc?.addPaths(['img/cc65.webp'])).toBe(true);
        expect(subInc?.finalize(plan)).toEqual(restrictGenerationMediaIndex(plan, subPaths, false));

        // Duplicate rejected when allowDuplicates=false.
        const dupInc = createIncrementalGenerationMediaRestrictor(geometry, false);
        expect(dupInc?.addPaths(['img/cc1.webp', 'img/cc1.webp'])).toBe(false);
        expect(dupInc?.finalize(plan)).toBeNull();

        // Missing/hole slot rejected at finalize time.
        const holeInc = createIncrementalGenerationMediaRestrictor(geometry, true);
        expect(holeInc?.addPaths(['img/cc1.webp', 'img/cc3.webp'])).toBe(true);
        expect(holeInc?.finalize(plan)).toBeNull();

        // Leading zero / out-of-range / wrong suffix rejected immediately.
        for (const badPath of ['img/cc01.webp', 'img/cc0.webp', 'img/cc66.webp', 'img/cc1.png', 'other/cc1.webp']) {
            const badInc = createIncrementalGenerationMediaRestrictor(geometry, true);
            expect(badInc?.addPaths([badPath])).toBe(false);
            expect(badInc?.finalize(plan)).toBeNull();
        }

        // Unsupported geometry version returns null.
        expect(createIncrementalGenerationMediaRestrictor({version: 3, slotCount: 4, count: 4, indexBytes: 128}, true)).toBeNull();
    });
});
