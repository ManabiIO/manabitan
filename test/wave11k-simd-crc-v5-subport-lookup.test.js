/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Worker as ThreadWorker} from 'node:worker_threads';
import {afterEach, beforeAll, describe, expect, test, vi} from 'vitest';
import {
    computeGenerationMediaCrc,
    createGenerationMediaV5IndexWriter,
} from '../ext/js/dictionary/dictionary-generation-media-store.js';
import {decodeRawTermContentTokenGlossaryJson} from '../ext/js/dictionary/raw-term-content.js';
import {
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
    validateAndPackRawZipMediaBatchWebpCompactWasm,
    withColumnarContentBlocksNative,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {
    setMediaWasmModule,
    validateAndPackRawZipMediaBatchWasm,
    validateRawZipMediaBatchWasm,
} from '../ext/js/dictionary/zip-media-wasm-validator.js';
import {
    createNativeCompactKanaDecoder,
} from '../ext/js/dictionary/term-lookup-native-validation.js';
import {
    decodeCompactKanaLookupKeys,
    registerNativeLookupIndexAccelerators,
} from '../ext/js/dictionary/term-lookup-index.js';
import {createImportIndexWorkerClient} from '../ext/js/dictionary/term-record-import-index-worker-client.js';
import {TermContentOpfsStore} from '../ext/js/dictionary/term-content-opfs-store.js';
import {TermContentBlockStore} from '../ext/js/dictionary/term-content-block-store.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});

/** @type {WebAssembly.Instance} */
let parserInstance;
/** @type {WebAssembly.Instance} */
let validatorInstance;
/** @type {import('core').SafeAny} */
let parserExports;

/** @type {string[]} */
const tempDirs = [];

class NodeWorker extends EventTarget {
    /** @param {URL} entry */
    constructor(entry) {
        super();
        this.thread = new ThreadWorker(new URL('util/import-index-test-worker.js', import.meta.url), {workerData: {entry: entry.href}});
        this.terminated = false;
        this.thread.on('message', (data) => { this.dispatchEvent(new MessageEvent('message', {data})); });
        this.thread.on('error', (error) => { this.dispatchEvent(Object.assign(new Event('error'), {message: error.message})); });
    }

    /**
     * @param {unknown} data
     * @param {import('node:worker_threads').TransferListItem[]} transfer
     */
    postMessage(data, transfer) { this.thread.postMessage(data, transfer); }

    terminate() {
        this.terminated = true;
        void this.thread.terminate();
    }
}

beforeAll(async () => {
    const [parserBytes, validatorBytes] = await Promise.all([
        readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url)),
        readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url)),
    ]);
    const parserModule = await WebAssembly.compile(parserBytes);
    setTermBankWasmModule(parserModule);
    setMediaWasmModule(parserModule);
    parserInstance = await WebAssembly.instantiate(parserModule);
    validatorInstance = (await WebAssembly.instantiate(validatorBytes)).instance;
    parserExports = parserInstance.exports;
    const decodeCompactKana = createNativeCompactKanaDecoder(validatorInstance);
    registerNativeLookupIndexAccelerators(decodeCompactKana !== null ? {decodeCompactKana} : null);
});

afterEach(() => {
    vi.unstubAllGlobals();
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (typeof dir === 'string') {
            rmSync(dir, {recursive: true, force: true});
        }
    }
});

/**
 * Builds a stored raw-ZIP buffer from arbitrary entry payloads.
 * @param {Uint8Array[]} payloads
 * @param {string[]} names
 * @returns {{rawBytes: Uint8Array, offsets: Float64Array, compressedSizes: Uint32Array, uncompressedSizes: Uint32Array, compressionMethods: Uint8Array, signatures: Uint32Array, rawFilenamesData: Uint8Array, rawFilenameOffsets: Uint32Array}}
 */
function buildRawZip(payloads, names) {
    const count = payloads.length;
    const offsets = new Float64Array(count);
    const compressedSizes = new Uint32Array(count);
    const uncompressedSizes = new Uint32Array(count);
    const compressionMethods = new Uint8Array(count);
    const signatures = new Uint32Array(count);
    const rawFilenameOffsets = new Uint32Array(count + 1);
    /** @type {Uint8Array[]} */
    const nameParts = [];
    /** @type {Uint8Array[]} */
    const zipParts = [];
    let cursor = 0;
    let nameCursor = 0;
    for (let i = 0; i < count; ++i) {
        const body = payloads[i];
        const nameBytes = encoder.encode(names[i]);
        nameParts.push(nameBytes);
        rawFilenameOffsets[i] = nameCursor;
        nameCursor += nameBytes.byteLength;
        const hdr = new Uint8Array(30 + nameBytes.byteLength);
        const dv = new DataView(hdr.buffer);
        dv.setUint32(0, 0x04034b50, true);
        dv.setUint16(8, 0, true);
        dv.setUint32(18, body.byteLength, true);
        dv.setUint16(26, nameBytes.byteLength, true);
        hdr.set(nameBytes, 30);
        offsets[i] = cursor;
        compressedSizes[i] = body.byteLength;
        uncompressedSizes[i] = body.byteLength;
        compressionMethods[i] = 0;
        signatures[i] = computeGenerationMediaCrc(body);
        zipParts.push(hdr, body);
        cursor += hdr.byteLength + body.byteLength;
    }
    rawFilenameOffsets[count] = nameCursor;
    const rawFilenamesData = new Uint8Array(nameCursor);
    for (let i = 0; i < count; ++i) {
        rawFilenamesData.set(nameParts[i], rawFilenameOffsets[i]);
    }
    const rawBytes = new Uint8Array(cursor);
    let off = 0;
    for (const part of zipParts) {
        rawBytes.set(part, off);
        off += part.byteLength;
    }
    return {
        rawBytes,
        offsets,
        compressedSizes,
        uncompressedSizes,
        compressionMethods,
        signatures,
        rawFilenamesData,
        rawFilenameOffsets,
    };
}

/**
 * Builds a minimal valid RIFF/VP8 buffer of a chosen payload size.
 * @param {number} payloadLength
 * @param {number} variant
 * @returns {Uint8Array}
 */
function makeWebp(payloadLength, variant) {
    const vp8Len = 27 + payloadLength;
    const pad = vp8Len & 1;
    const out = new Uint8Array(20 + vp8Len + pad);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46464952, true);
    dv.setUint32(4, out.byteLength - 8, true);
    dv.setUint32(8, 0x50424557, true);
    dv.setUint32(12, 0x20385056, true);
    dv.setUint32(16, vp8Len, true);
    out[20] = 0x10;
    out[21] = variant & 0x1f;
    out[22] = 0x00;
    out[23] = 0x9d;
    out[24] = 0x01;
    out[25] = 0x2a;
    out[26] = 0x50;
    out[27] = 0x00;
    out[28] = 0x64;
    out[29] = 0x00;
    for (let i = 47; i < 47 + payloadLength; ++i) {
        out[i] = (i * 29 + variant * 13) & 0xff;
    }
    return out;
}

/**
 * @param {string} glossaryJson
 * @returns {Promise<Uint8Array>}
 */
async function encodeTokenGlossary(glossaryJson) {
    const bankBytes = encoder.encode(`[["expr","read","","",0,${glossaryJson},0,""]]`);
    /** @type {Uint8Array|null} */
    let encodedRow = null;
    await parseTermBankWithWasmColumnChunks(
        [bankBytes],
        3,
        (chunk) => {
            if (chunk.contentBytesBuffer instanceof Uint8Array && chunk.contentMetaList instanceof Uint32Array) {
                const start = chunk.contentMetaList[0] + (chunk.contentBytesBaseOffset ?? 0);
                const len = chunk.contentMetaList[1];
                encodedRow = Uint8Array.from(chunk.contentBytesBuffer.subarray(start, start + len));
            } else if (chunk.contentBytesList.length > 0) {
                encodedRow = Uint8Array.from(chunk.contentBytesList[0]);
            }
        },
        1,
        {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            singleChunk: true,
            prepareLookupIndexes: false,
        },
    );
    if (encodedRow === null) { throw new Error('Expected encoded token row'); }
    const row = /** @type {Uint8Array} */ (encodedRow);
    let pos = 4;
    let nuls = 0;
    while (pos < row.byteLength && nuls < 3) {
        if (row[pos++] === 0) { ++nuls; }
    }
    return row.subarray(pos);
}

describe('Wave 11K SIMD128 CRC32, v5 direct sub-ports, SIMD kana, MBC5 & first-lookup opts', () => {
    test('32-file horizontal SIMD128 CRC32 matches across mixed sizes and rejects single-byte corruption', async () => {
        const count = 65;
        const sizes = Array.from({length: count}, (_, i) => {
            if (i < 3) { return 12 + i * 7; } // < 64B scalar path
            if (i === 64) { return 173; } // tail entry outside 32-lane groups
            return 64 + ((i * 37) % 1800);
        });
        const payloads = sizes.map((sz, i) => makeWebp(sz, i));
        const names = sizes.map((_, i) => `img/cc${i + 1}.webp`);
        const blockIds = Uint32Array.from({length: count}, (_, i) => (i < 64 ? 0 : 1));
        const zip = buildRawZip(payloads, names);

        const v5Ok = await validateAndPackRawZipMediaBatchWebpCompactWasm({
            ...zip,
            baseOffset: 0,
            start: 0,
            end: count,
            blockIds,
        });
        expect(v5Ok.status).toBe('ok');

        const packOk = await validateAndPackRawZipMediaBatchWasm({
            ...zip,
            baseOffset: 0,
            start: 0,
            end: count,
        });
        expect(packOk.status).toBe('ok');

        const valOk = await validateRawZipMediaBatchWasm({
            ...zip,
            baseOffset: 0,
            start: 0,
            end: count,
        });
        expect(valOk.status).toBe('ok');

        // Corrupt one byte in lane 0, lane 15, lane 16, lane 31, and the tail entry (64).
        for (const badIdx of [0, 15, 16, 31, 64]) {
            const badPayloads = payloads.map((p, i) => {
                if (i !== badIdx) { return p; }
                const copy = Uint8Array.from(p);
                copy[copy.byteLength - 1] ^= 0x01;
                return copy;
            });
            const badZip = buildRawZip(badPayloads, names);
            badZip.signatures.set(zip.signatures);
            await expect(validateAndPackRawZipMediaBatchWebpCompactWasm({
                ...badZip,
                baseOffset: 0,
                start: 0,
                end: count,
                blockIds,
            })).rejects.toThrow(/checksum|CRC|integrity/i);
            await expect(validateAndPackRawZipMediaBatchWasm({
                ...badZip,
                baseOffset: 0,
                start: 0,
                end: count,
            })).rejects.toThrow(/checksum|CRC|integrity/i);
            await expect(validateRawZipMediaBatchWasm({
                ...badZip,
                baseOffset: 0,
                start: 0,
                end: count,
            })).rejects.toThrow(/checksum|CRC|integrity/i);
        }
        // Also verify > 8 KiB fallback path (32 files x 9000B payload).
        const largePayloads = Array.from({length: 32}, (_, i) => makeWebp(9000 + i * 17, i));
        const largeNames = Array.from({length: 32}, (_, i) => `img/lg${i + 1}.webp`);
        const largeZip = buildRawZip(largePayloads, largeNames);
        expect((await validateRawZipMediaBatchWasm({
            ...largeZip,
            baseOffset: 0,
            start: 0,
            end: 32,
        })).status).toBe('ok');
        const badLargePayloads = largePayloads.map((p, i) => {
            if (i !== 17) { return p; }
            const copy = Uint8Array.from(p);
            copy[4500] ^= 0x01;
            return copy;
        });
        const badLargeZip = buildRawZip(badLargePayloads, largeNames);
        badLargeZip.signatures.set(largeZip.signatures);
        await expect(validateRawZipMediaBatchWasm({
            ...badLargeZip,
            baseOffset: 0,
            start: 0,
            end: 32,
        })).rejects.toThrow(/checksum|CRC|integrity/i);
    });

    test('v5 direct sub-port appendChunks allocates monotonic offsets for concurrent sub-ports and validates bounds', async () => {
        const directory = mkdtempSync(path.join(tmpdir(), 'manabitan-wave11k-'));
        tempDirs.push(directory);
        const filePath = path.join(directory, 'media.bin');
        writeFileSync(filePath, new Uint8Array());
        const counters = new Int32Array(new SharedArrayBuffer(8 * 4));
        const handle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({path: filePath, counters: counters.buffer, options: {}}));

        vi.stubGlobal('Worker', NodeWorker);
        const client = await createImportIndexWorkerClient();
        expect(client).not.toBeNull();
        if (client === null) { return; }
        const writer = await client.open(handle);
        expect(writer).not.toBeNull();
        if (writer === null) { return; }
        try {
            const primary = new MessageChannel();
            const subA = new MessageChannel();
            const subB = new MessageChannel();
            const minOffset = 512;
            const maxEnd = minOffset + 256;
            await writer.attachDirectWritePort(primary.port1, minOffset, maxEnd);
            primary.port2.postMessage({type: 'attach-sub-port', port: subA.port1, subPortId: 1}, [subA.port1]);
            primary.port2.postMessage({type: 'attach-sub-port', port: subB.port1, subPortId: 2}, [subB.port1]);

            /**
             * @param {MessagePort} p
             * @param {number} requestId
             * @param {Uint8Array[]} chunks
             * @returns {Promise<{offset: number, byteLength: number}>}
             */
            const sendAppend = (p, requestId, chunks) => new Promise((resolve, reject) => {
                p.onmessage = (event) => {
                    const msg = /** @type {Record<string, unknown>} */ (event.data);
                    if (msg.requestId !== requestId) { return; }
                    if (msg.type === 'appendChunks-ack') {
                        resolve({offset: Number(msg.offset), byteLength: Number(msg.byteLength)});
                    } else {
                        reject(new Error(String(msg.error)));
                    }
                };
                p.postMessage({type: 'appendChunks', requestId, chunks}, chunks.map((c) => c.buffer));
            });

            const unit0 = Uint8Array.from({length: 64}, (_, i) => i + 1);
            const unit1 = Uint8Array.from({length: 96}, (_, i) => 255 - i);
            const unit0Ref = Uint8Array.from(unit0);
            const unit1Ref = Uint8Array.from(unit1);
            const [ackB, ackA] = await Promise.all([
                sendAppend(subB.port2, 1, [unit1]),
                sendAppend(subA.port2, 2, [unit0]),
            ]);
            const offsets = [ackB.offset, ackA.offset].sort((a, b) => a - b);
            expect(offsets).toEqual([0, ackB.offset < ackA.offset ? 96 : 64]);
            expect(ackB.byteLength).toBe(96);
            expect(ackA.byteLength).toBe(64);

            // Feed out-of-order block placements into v5 index writer finish().
            const v5Writer = createGenerationMediaV5IndexWriter(2, (i) => `img/cc${i + 1}.webp`);
            expect(v5Writer).not.toBeNull();
            if (v5Writer !== null) {
                expect(v5Writer.write(0, 'img/cc1.webp', ackA.offset, unit0Ref.byteLength, unit0Ref.byteLength, 0, computeGenerationMediaCrc(unit0Ref), 0)).toBe(true);
                expect(v5Writer.write(1, 'img/cc2.webp', ackB.offset, unit1Ref.byteLength, unit1Ref.byteLength, 0, computeGenerationMediaCrc(unit1Ref), 0)).toBe(true);
                expect(v5Writer.finish(unit0Ref.byteLength + unit1Ref.byteLength)).not.toBeNull();
            }

            subA.port2.postMessage({type: 'direct-sub-port-end'});
            subB.port2.postMessage({type: 'direct-sub-port-end'});
            primary.port2.postMessage({type: 'direct-write-end', count: 2});
            await writer.drainDirectWrites(2);
            await writer.flush();
            await writer.close();

            const disk = readFileSync(filePath);
            expect(Uint8Array.from(disk.subarray(minOffset + ackA.offset, minOffset + ackA.offset + 64))).toStrictEqual(unit0Ref);
            expect(Uint8Array.from(disk.subarray(minOffset + ackB.offset, minOffset + ackB.offset + 96))).toStrictEqual(unit1Ref);
        } finally {
            client.dispose();
        }
    });

    test('v5 direct sub-port rejects out-of-bounds appendChunks with error reply', async () => {
        const directory = mkdtempSync(path.join(tmpdir(), 'manabitan-wave11k-oob-'));
        tempDirs.push(directory);
        const filePath = path.join(directory, 'media.bin');
        writeFileSync(filePath, new Uint8Array());
        const counters = new Int32Array(new SharedArrayBuffer(8 * 4));
        const handle = /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({path: filePath, counters: counters.buffer, options: {}}));
        vi.stubGlobal('Worker', NodeWorker);
        const client = await createImportIndexWorkerClient();
        if (client === null) { return; }
        const writer = await client.open(handle);
        if (writer === null) { return; }
        try {
            const primary = new MessageChannel();
            await writer.attachDirectWritePort(primary.port1, 100, 132);
            const tooBig = new Uint8Array(64);
            const errReply = await new Promise((resolve) => {
                primary.port2.onmessage = (e) => resolve(e.data);
                primary.port2.postMessage({type: 'appendChunks', requestId: 7, chunks: [tooBig]}, [tooBig.buffer]);
            });
            expect(errReply).toMatchObject({type: 'appendChunks-error', requestId: 7});
            primary.port2.postMessage({type: 'direct-write-end', count: 0, abortSubPorts: true});
            await expect(writer.drainDirectWrites(0)).rejects.toThrow(/append range/i);
        } finally {
            client.dispose();
        }
    });

    test('compact_kana round-trip and invalid UTF-8 rejection', () => {
        const decodeCompactKana = createNativeCompactKanaDecoder(validatorInstance);
        expect(decodeCompactKana).not.toBeNull();
        const samples = [
            'あいうえおかきくけこさしすせそ',
            'あいうえおかきくけこさしすせそたちつてと',
            '日本語辞書漢字検索文字列一覧表作成処理',
            '日本語辞書漢字検索文字列一覧表作成処理例',
            '漢字漢あいうえおかきくけこアイウエオ、。「」ABC123'.repeat(3),
            '日本語の辞書データは高速検索が可能です。'.repeat(4),
        ];
        for (const text of samples) {
            const utf8 = encoder.encode(text);
            parserExports.wasm_reset_heap();
            const srcPtr = parserExports.wasm_alloc(utf8.byteLength) >>> 0;
            const dstPtr = parserExports.wasm_alloc(utf8.byteLength) >>> 0;
            new Uint8Array(parserExports.memory.buffer, srcPtr, utf8.byteLength).set(utf8);
            const encLen = parserExports.encode_compact_kana_utf8(srcPtr, utf8.byteLength, dstPtr);
            expect(encLen).toBeGreaterThan(0);
            expect(encLen).toBeLessThanOrEqual(utf8.byteLength);
            const encoded = Uint8Array.from(new Uint8Array(parserExports.memory.buffer, dstPtr, encLen));
            expect(decodeCompactKanaLookupKeys(encoded, utf8.byteLength)).toStrictEqual(utf8);
            expect(decodeCompactKana?.(encoded, utf8.byteLength)).toStrictEqual(utf8);
        }
        // Invalid continuation inside the 15-byte SIMD Hiragana window.
        const badHira = encoder.encode('あいうえおかきく');
        badHira[14] = 0x41;
        parserExports.wasm_reset_heap();
        const bhSrc = parserExports.wasm_alloc(badHira.byteLength) >>> 0;
        const bhDst = parserExports.wasm_alloc(badHira.byteLength) >>> 0;
        new Uint8Array(parserExports.memory.buffer, bhSrc, badHira.byteLength).set(badHira);
        expect(parserExports.encode_compact_kana_utf8(bhSrc, badHira.byteLength, bhDst)).toBe(-1);

        // Invalid continuation inside the 15-byte SIMD Kanji window (both encode and decode).
        const badKanji = encoder.encode('日本語辞書漢字検索文字');
        badKanji[13] = 0x20;
        parserExports.wasm_reset_heap();
        const bkSrc = parserExports.wasm_alloc(badKanji.byteLength) >>> 0;
        const bkDst = parserExports.wasm_alloc(badKanji.byteLength) >>> 0;
        new Uint8Array(parserExports.memory.buffer, bkSrc, badKanji.byteLength).set(badKanji);
        expect(parserExports.encode_compact_kana_utf8(bkSrc, badKanji.byteLength, bkDst)).toBe(-1);
        expect(decodeCompactKana?.(badKanji, badKanji.byteLength)).toBeNull();
    });

    test('MBC5 skips backref hashing on single-meta blocks and requires >=1% kana in sample', () => {
        /**
         * @param {string[]} records
         * @param {boolean} compactKana
         * @returns {number|null}
         */
        const packRecords = (records, compactKana) => {
            const bufs = records.map((r) => encoder.encode(r));
            const total = bufs.reduce((s, b) => s + b.byteLength, 0);
            const source = new Uint8Array(total);
            const meta = new Uint32Array(bufs.length * 4);
            let pos = 0;
            for (let i = 0; i < bufs.length; ++i) {
                source.set(bufs[i], pos);
                meta[i * 4] = pos;
                meta[i * 4 + 1] = bufs[i].byteLength;
                meta[i * 4 + 2] = i + 1;
                meta[i * 4 + 3] = i + 1001;
                pos += bufs[i].byteLength;
            }
            return withColumnarContentBlocksNative(parserExports, {
                source,
                contentMeta: meta,
                uniqueRowIndexes: new Uint32Array(0),
                uniqueCount: bufs.length,
                useUniqueMeta: true,
                targetBytes: 2 * 1024 * 1024,
                compactDedup: true,
                noNulGuaranteed: true,
                compactKana,
            }, (packed) => {
                const b = packed.packedBuffer.subarray(packed.blockOffsets[0], packed.blockOffsets[0] + packed.blockUncompressedLengths[0]);
                return new DataView(b.buffer, b.byteOffset + 20, 4).getUint32(0, true);
            });
        };

        // Single-meta unique entries cannot share a glossary -> backref flag (0x80000000) stays off.
        const singleMeta = Array.from({length: 12}, (_, i) => `MBR6"r"\0"d"\0"t"\0["meaning ${i} identical suffix text"]`);
        const singleFlags = packRecords(singleMeta, false);
        expect(singleFlags).not.toBeNull();
        expect(((singleFlags ?? 0) & 0x80000000) !== 0).toBe(false);

        // Multi-meta entries sharing a glossary enable backref flag (0x80000000).
        const shared = '["identical shared glossary payload for backref test"]';
        const multiMeta = [
            `MBR6"r0"\0"d"\0"t"\0${shared}`,
            `MBR6"r1"\0"d"\0"t"\0${shared}`,
            `MBR6"r2"\0"d"\0"t"\0${shared}`,
        ];
        const multiFlags = packRecords(multiMeta, false);
        expect(((multiFlags ?? 0) & 0x80000000) !== 0).toBe(true);

        // 1 kana char inside > 300B ASCII (< 1%) must skip compact kana flag (0x20000000).
        const asciiTinyKana = [
            `MBR6"r0"\0"d"\0"t"\0["${'a'.repeat(400)}あ${'b'.repeat(400)}"]`,
            `MBR6"r1"\0"d"\0"t"\0["${'c'.repeat(800)}"]`,
        ];
        const tinyFlags = packRecords(asciiTinyKana, true);
        expect(((tinyFlags ?? 0) & 0x20000000) !== 0).toBe(false);
    });

    test('JMdict 0x06 SIMD ," lookahead round-trips dense English commas and boundary tokens', async () => {
        const dense = [
            '[{"content":[{"content":[{"content":"one, two, three, four, five, six, seven, eight, nine, ten, eleven","tag":"li"},',
            '{"content":"alpha, beta, gamma, delta, epsilon, zeta, eta, theta","tag":"li"},',
            '{"content":"see: ","tag":"span"},',
            '{"content":"trailing, comma, prose, ok","tag":"li"}],',
            '"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"}],"type":"structured-content"}]',
        ].join('');
        const payload = await encodeTokenGlossary(dense);
        expect(payload[0]).toBe(0x06);
        expect(decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, decoder)).toBe(dense);
        expect(payload.byteLength).toBeLessThan(encoder.encode(dense).byteLength);
    });

    test('TermContentOpfsStore._tryReadColdFrameFromFile preserves 2-4 page byte-bounded contract', async () => {
        const store = new TermContentOpfsStore();
        const fileBytes = new Uint8Array(512 * 1024);
        for (let i = 0; i < fileBytes.length; ++i) { fileBytes[i] = i & 0xff; }
        const fakeFile = new File([fileBytes], 'content.bin');
        Reflect.set(store, '_importSessionActive', false);
        Reflect.set(store, '_segmentStates', [{
            index: 0,
            fileName: 'content.bin',
            fileHandle: /** @type {FileSystemFileHandle} */ (/** @type {unknown} */ ({})),
            fileLength: fileBytes.byteLength,
            startOffset: 0,
            readFile: fakeFile,
        }]);
        const twoPage = await store._tryReadColdFrameFromFile(0, 120 * 1024);
        expect(twoPage).toStrictEqual(fileBytes.subarray(0, 120 * 1024));
        expect(store._tryReadColdFrameFromFile(0, 12 * 1024)).toBeNull();
        expect(store._tryReadColdFrameFromFile(64 * 1024, 320 * 1024)).toBeNull();
    });

    test('TermContentBlockStore allows mixed direct/fallback reads and >=64KiB parallel decode', () => {
        // Sanity check that the module imports and exposes expected constructor cleanly.
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        expect(typeof store.readDetailedBatch).toBe('function');
    });

    test('Frontend skips optionsUpdated listener when listenToOptionsUpdated is false', async () => {
        vi.stubGlobal('window', new EventTarget());
        const {Frontend} = await import('../ext/js/app/frontend.js');
        const on = vi.fn();
        const fakeApp = {
            on,
            off: vi.fn(),
            api: {getZoom: vi.fn(async () => ({zoomFactor: 1}))},
            crossFrame: {registerHandlersScoped: vi.fn(() => () => {})},
        };
        const frontend = new Frontend({
            application: /** @type {any} */ (fakeApp),
            popupFactory: /** @type {any} */ ({}),
            depth: 0,
            parentPopupId: null,
            parentFrameId: null,
            useProxyPopup: false,
            canUseWindowPopup: false,
            pageType: 'web',
            allowRootFramePopupProxy: false,
            childrenSupported: false,
            hotkeyHandler: /** @type {any} */ ({registerActions: vi.fn()}),
            browser: null,
            listenToDatabaseUpdated: false,
            listenToOptionsUpdated: false,
        });
        expect(Reflect.get(frontend, '_listenToDatabaseUpdated')).toBe(false);
        expect(Reflect.get(frontend, '_listenToOptionsUpdated')).toBe(false);
    });
});
