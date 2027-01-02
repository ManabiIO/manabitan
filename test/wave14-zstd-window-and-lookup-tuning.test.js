/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {beforeAll, describe, expect, test} from 'vitest';
import {
    compress,
    compressUsingDict,
    createCCtx,
    createDCtx,
    decompress,
    decompressUsingDict,
    freeCCtx,
    freeDCtx,
    init as initZstd,
} from '../dev/lib/zstd-wasm.js';
import {partitionSourceBanksBalanced} from '../ext/js/dictionary/term-bank-wasm-parser.js';

const encoder = new TextEncoder();

/**
 * Generates a pseudorandom buffer that does not compress well on its own, so
 * a repeat > 8 MiB apart only shrinks when windowLog > 23 is enabled.
 * @param {number} size
 * @param {number} seed
 * @returns {Uint8Array}
 */
function buildPseudoRandomBlock(size, seed) {
    const out = new Uint8Array(size);
    let state = seed >>> 0;
    for (let i = 0; i < size; ++i) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[i] = (state >>> 24) ^ ((state >>> 16) & 0xff);
    }
    return out;
}

/**
 * Builds a 9 MiB payload with an identical 64 KiB pseudorandom block at
 * offset 0 and offset 8.5 MiB (distance 8.5 MiB > default 8 MiB windowLog=23).
 * @returns {Uint8Array}
 */
function buildWideWindowPayload() {
    const totalBytes = 9 * 1024 * 1024;
    const blockBytes = 64 * 1024;
    const payload = new Uint8Array(totalBytes);
    const repeatBlock = buildPseudoRandomBlock(blockBytes, 0x51a7beef);
    payload.set(repeatBlock, 0);
    payload.copyWithin(Math.floor(8.5 * 1024 * 1024), 0, blockBytes);
    return payload;
}

/**
 * Trains a valid formatted Zstd dictionary (magic 0xEC30A437, non-zero dictID)
 * using the repo's portable WASM trainer.
 * @returns {Promise<Uint8Array>}
 */
async function trainFormattedDictionary() {
    const wasmBytes = await readFile(new URL('../ext/js/dictionary/zstd-trainer.wasm', import.meta.url));
    const loadedModule = await import('../ext/js/dictionary/zstd-trainer-module.js');
    const createModule = /** @type {(options: {wasmBinary: Uint8Array}) => Promise<any>} */ (
        /** @type {unknown} */ (loadedModule.default)
    );
    const mod = await createModule({wasmBinary: new Uint8Array(wasmBytes)});
    const corpus = encoder.encode(
        '["word","pos":"n","gloss":"definition phrase with example usage and synonym"];\n'.repeat(2048),
    );
    const sampleCount = 32;
    const sampleSize = 2048;
    const samples = new Uint8Array(sampleCount * sampleSize);
    const lengths = new Uint32Array(sampleCount);
    for (let i = 0; i < sampleCount; ++i) {
        const start = (i * 517) % (corpus.byteLength - sampleSize);
        samples.set(corpus.subarray(start, start + sampleSize), i * sampleSize);
        lengths[i] = sampleSize;
    }
    const capacity = 8192;
    const inputPtr = mod._malloc(samples.byteLength);
    const tablePtr = mod._malloc(lengths.byteLength);
    const dstPtr = mod._malloc(capacity);
    const outLenPtr = mod._malloc(4);
    try {
        mod.HEAPU8.set(samples, inputPtr);
        mod.HEAPU8.set(new Uint8Array(lengths.buffer), tablePtr);
        mod.HEAPU8.fill(0, outLenPtr, outLenPtr + 4);
        const status = mod._manabitan_train_dictionary(dstPtr, capacity, inputPtr, samples.byteLength, tablePtr, sampleCount, 0, 3, outLenPtr);
        expect(status).toBe(0);
        const written = new DataView(mod.HEAPU8.buffer).getUint32(outLenPtr, true);
        expect(written).toBeGreaterThanOrEqual(8);
        return mod.HEAPU8.slice(dstPtr, dstPtr + written);
    } finally {
        mod._free(inputPtr);
        mod._free(tablePtr);
        mod._free(dstPtr);
        mod._free(outLenPtr);
    }
}

/** @type {Uint8Array} */
let widePayload;
/** @type {Uint8Array} */
let formattedDict;

beforeAll(async () => {
    const zstdBytes = await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url));
    const zstdModule = await WebAssembly.compile(zstdBytes);
    await initZstd('/lib/zstd.wasm', zstdModule);
    widePayload = buildWideWindowPayload();
    formattedDict = await trainFormattedDictionary();
});

describe('Wave 14 Zstd wide-window (windowLog=24) for >8 MiB L19 frames', () => {
    test('compress(payload, 19) matches across 8.5 MiB and round-trips cleanly', {timeout: 120_000}, () => {
        const compressed = compress(widePayload, 19);
        expect(compressed.byteLength).toBeLessThan(80 * 1024);
        const restored = decompress(compressed, {maxOutputSize: widePayload.byteLength});
        expect(restored.byteLength).toBe(widePayload.byteLength);
        expect(Buffer.from(restored).equals(widePayload)).toBe(true);
    });

    test('compressUsingDict matches across 8.5 MiB for empty and formatted dicts and keeps CCtx clean', {timeout: 120_000}, () => {
        const cctx = createCCtx();
        const dctx = createDCtx();
        const empty = new Uint8Array(0);
        const small = encoder.encode('["テスト","てすと","n","",100,["test"],1,""]'.repeat(256));
        const medium = encoder.encode('["辞書","じしょ","n","",50,["dictionary entry sample"],2,""]'.repeat(2048));
        try {
            const cEmpty = compressUsingDict(cctx, widePayload, empty, 19);
            expect(cEmpty.byteLength).toBeLessThan(80 * 1024);
            const rEmpty = decompressUsingDict(dctx, cEmpty, null, {maxOutputSize: widePayload.byteLength});
            expect(Buffer.from(rEmpty).equals(widePayload)).toBe(true);

            const cFormatted = compressUsingDict(cctx, widePayload, formattedDict, 19);
            expect(cFormatted[4] & 0x03).toBe(0);
            expect(cFormatted.byteLength).toBeLessThan(80 * 1024);
            const rFormatted = decompressUsingDict(dctx, cFormatted, formattedDict, {maxOutputSize: widePayload.byteLength});
            expect(Buffer.from(rFormatted).equals(widePayload)).toBe(true);

            for (const [level, data] of /** @type {Array<[number, Uint8Array]>} */ ([[1, small], [4, medium], [19, small]])) {
                const compressed = compressUsingDict(cctx, data, empty, level);
                expect(compressed.byteLength).toBeGreaterThan(0);
                const restored = decompressUsingDict(dctx, compressed, null, {maxOutputSize: data.byteLength});
                expect(Buffer.from(restored).equals(data)).toBe(true);
            }
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });
});

describe('Wave 14 partitionSourceBanksBalanced edge splitting', () => {
    test('preserves default balanced partitioning when edge splitting is disabled', () => {
        const sources = Array.from({length: 24}, (_, i) => ({id: i, estimatedBytes: 1024 * (1 + (i % 3))}));
        const groups = partitionSourceBanksBalanced(sources, 6);
        expect(groups).toHaveLength(6);
        expect(groups.flat().map((s) => s.id)).toEqual(sources.map((s) => s.id));
    });

    test('splits first group and final two groups at balanced midpoints without losing or duplicating sources', () => {
        const sources = Array.from({length: 52}, (_, i) => ({id: i, estimatedBytes: 1024 * (1 + (i % 5))}));
        const baseGroups = partitionSourceBanksBalanced(sources, 12, false, 0);
        const splitGroups = partitionSourceBanksBalanced(sources, 12, true, 2);

        expect(baseGroups).toHaveLength(12);
        expect(splitGroups).toHaveLength(15);
        expect(splitGroups.flat().map((s) => s.id)).toEqual(sources.map((s) => s.id));

        // First base group is split into first two groups in splitGroups.
        expect([...splitGroups[0], ...splitGroups[1]].map((s) => s.id)).toEqual(baseGroups[0].map((s) => s.id));
        // Middle groups remain intact.
        for (let i = 1; i < 10; ++i) {
            expect(splitGroups[i + 1].map((s) => s.id)).toEqual(baseGroups[i].map((s) => s.id));
        }
        // Final two base groups are each split into two groups.
        expect([...splitGroups[11], ...splitGroups[12]].map((s) => s.id)).toEqual(baseGroups[10].map((s) => s.id));
        expect([...splitGroups[13], ...splitGroups[14]].map((s) => s.id)).toEqual(baseGroups[11].map((s) => s.id));
    });
});
