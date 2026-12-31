/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {beforeAll, describe, expect, test} from 'vitest';
import {
    compressUsingDict,
    compressUsingDictWithPrefix,
    createCCtx,
    createDCtx,
    decompressUsingDict,
    freeCCtx,
    freeDCtx,
    init as initZstd,
} from '../dev/lib/zstd-wasm.js';
import {pairLargePlainSingleBankGroups} from '../ext/js/dictionary/term-bank-wasm-parser.js';

const encoder = new TextEncoder();

/**
 * Generates deterministic semi-repetitive UTF-8 dictionary-like text that shows
 * a measurable gap between level 15 (btlazy2) and level 19 (btultra2) and
 * exercises formatted dictionary compression.
 * @param {number} targetBytes
 * @returns {Uint8Array}
 */
function buildPayload(targetBytes) {
    const pieces = [];
    let total = 0;
    let index = 0;
    while (total < targetBytes) {
        const line = `["word_${index % 400}","pos":"n","gloss":"definition phrase ${index % 97} referring to concept ${(index * 7) % 193} with example usage ${index % 31} and synonym ${index % 53}"];\n`;
        const bytes = encoder.encode(line);
        pieces.push(bytes);
        total += bytes.byteLength;
        ++index;
    }
    const output = new Uint8Array(targetBytes);
    let cursor = 0;
    for (const piece of pieces) {
        const take = Math.min(piece.byteLength, targetBytes - cursor);
        output.set(piece.subarray(0, take), cursor);
        cursor += take;
        if (cursor >= targetBytes) { break; }
    }
    return output;
}

/**
 * Trains a valid formatted Zstd dictionary (magic 0xEC30A437, non-zero dictID)
 * using the repo's portable WASM trainer.
 * @param {Uint8Array} corpus
 * @returns {Promise<Uint8Array>}
 */
async function trainFormattedDictionary(corpus) {
    const wasmBytes = await readFile(new URL('../ext/js/dictionary/zstd-trainer.wasm', import.meta.url));
    const loadedModule = await import('../ext/js/dictionary/zstd-trainer-module.js');
    const createModule = /** @type {(options: {wasmBinary: Uint8Array}) => Promise<any>} */ (
        /** @type {unknown} */ (loadedModule.default)
    );
    const mod = await createModule({wasmBinary: new Uint8Array(wasmBytes)});
    const sampleCount = 32;
    const sampleSize = 4096;
    const totalSampleBytes = sampleCount * sampleSize;
    const samples = new Uint8Array(totalSampleBytes);
    const lengths = new Uint32Array(sampleCount);
    for (let i = 0; i < sampleCount; ++i) {
        const start = (i * 1999) % (corpus.byteLength - sampleSize);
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
let formattedDict;
/** @type {Uint8Array} */
let largePayload;
/** @type {Uint8Array} */
let smallPayload;

beforeAll(async () => {
    const zstdBytes = await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url));
    const zstdModule = await WebAssembly.compile(zstdBytes);
    await initZstd('/lib/zstd.wasm', zstdModule);
    largePayload = buildPayload(1024 * 1024 + 64 * 1024);
    smallPayload = largePayload.subarray(0, 64 * 1024);
    formattedDict = await trainFormattedDictionary(largePayload);
});

describe('Wave 12 Zstd btultra2 and dictless large high-level frames', () => {
    test('trained dictionary carries Zstd formatted magic and non-zero dictID', () => {
        expect(formattedDict[0]).toBe(0x37);
        expect(formattedDict[1]).toBe(0xa4);
        expect(formattedDict[2]).toBe(0x30);
        expect(formattedDict[3]).toBe(0xec);
        expect(formattedDict[4] | formattedDict[5] | formattedDict[6] | formattedDict[7]).not.toBe(0);
    });

    test('level 19 (btultra2) strictly beats level 15 (btlazy2) on a >= 1 MiB payload', {timeout: 60_000}, () => {
        const cctx = createCCtx();
        const dctx = createDCtx();
        try {
            const empty = new Uint8Array(0);
            const c15 = compressUsingDict(cctx, largePayload, empty, 15);
            const c19 = compressUsingDict(cctx, largePayload, empty, 19);
            expect(c19.byteLength).toBeLessThan(c15.byteLength);
            expect(decompressUsingDict(dctx, c19, null, {maxOutputSize: largePayload.byteLength})).toEqual(largePayload);
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });

    test('keeps formatted dictID for < 1 MiB at L19 and >= 1 MiB at L3..L15', {timeout: 60_000}, () => {
        const cctx = createCCtx();
        const dctx = createDCtx();
        try {
            const smallL19 = compressUsingDict(cctx, smallPayload, formattedDict, 19);
            expect(smallL19[4] & 0x03).not.toBe(0);
            expect(decompressUsingDict(dctx, smallL19, formattedDict, {maxOutputSize: smallPayload.byteLength})).toEqual(smallPayload);

            const largeL3 = compressUsingDict(cctx, largePayload, formattedDict, 3);
            expect(largeL3[4] & 0x03).not.toBe(0);
            expect(decompressUsingDict(dctx, largeL3, formattedDict, {maxOutputSize: largePayload.byteLength})).toEqual(largePayload);

            const largeL14 = compressUsingDict(cctx, largePayload, formattedDict, 14);
            expect(largeL14[4] & 0x03).not.toBe(0);
            expect(decompressUsingDict(dctx, largeL14, formattedDict, {maxOutputSize: largePayload.byteLength})).toEqual(largePayload);

            const largeL15 = compressUsingDict(cctx, largePayload, formattedDict, 15);
            expect(largeL15[4] & 0x03).not.toBe(0);
            expect(decompressUsingDict(dctx, largeL15, formattedDict, {maxOutputSize: largePayload.byteLength})).toEqual(largePayload);
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });

    test('bypasses formatted dict for >= 1 MiB at L16 and L19 MBC2', {timeout: 60_000}, () => {
        const cctx = createCCtx();
        const dctx = createDCtx();
        try {
            const largeL16 = compressUsingDict(cctx, largePayload, formattedDict, 16);
            expect(largeL16[4] & 0x03).toBe(0);
            expect(decompressUsingDict(dctx, largeL16, formattedDict, {maxOutputSize: largePayload.byteLength})).toEqual(largePayload);

            const largeL19Mbc2 = compressUsingDictWithPrefix(cctx, largePayload, formattedDict, 12, 19, true);
            expect(largeL19Mbc2[12 + 4] & 0x03).toBe(0);
            expect(decompressUsingDict(dctx, largeL19Mbc2, formattedDict, {verifyEnvelope: true, maxOutputSize: largePayload.byteLength})).toEqual(largePayload);
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });

    test('never bypasses unformatted/raw dictionaries even at >= 1 MiB L19', {timeout: 60_000}, () => {
        const cctx = createCCtx();
        const dctx = createDCtx();
        try {
            const rawDict = encoder.encode('raw-unformatted-dictionary-bytes-for-testing-'.repeat(64));
            const compressed = compressUsingDict(cctx, largePayload, rawDict, 19);
            expect(compressed[4] & 0x03).toBe(0);
            expect(decompressUsingDict(dctx, compressed, rawDict, {maxOutputSize: largePayload.byteLength})).toEqual(largePayload);
            expect(() => decompressUsingDict(dctx, compressed, null, {maxOutputSize: largePayload.byteLength})).toThrow();
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });
});

describe('Wave 12 pairLargePlainSingleBankGroups', () => {
    test('pairs <= 36 MiB lemma banks (sum <= 72 MiB) and <= 4 MiB inflection banks without mixing classes', () => {
        const MiB = 1024 * 1024;
        const groups = [
            [{estimatedBytes: 70 * MiB, id: '1'}],
            [{estimatedBytes: 40 * MiB, id: '2'}],
            [{estimatedBytes: 36 * MiB, id: '3'}],
            [{estimatedBytes: 35 * MiB, id: '4'}],
            [{estimatedBytes: 36 * MiB, id: '5'}],
            [{estimatedBytes: 37 * MiB, id: '6'}],
            [{estimatedBytes: 25 * MiB, id: '7'}],
            [{estimatedBytes: 2 * MiB, id: '8'}],
            [{estimatedBytes: 2 * MiB, id: '9'}],
            [{estimatedBytes: 2 * MiB, id: '10'}],
        ];
        const paired = pairLargePlainSingleBankGroups(groups);
        expect(paired.map((g) => g.map((x) => x.id))).toEqual([
            ['1'],
            ['2'],
            ['3', '4'],
            ['5'],
            ['6'],
            ['7'],
            ['8', '9'],
            ['10'],
        ]);
    });

    test('does not pair two medium banks whose sum exceeds 72 MiB', () => {
        const MiB = 1024 * 1024;
        const groups = [
            [{estimatedBytes: 36 * MiB, id: 'a'}],
            [{estimatedBytes: 36 * MiB + 1, id: 'b'}],
        ];
        const paired = pairLargePlainSingleBankGroups(groups);
        expect(paired.map((g) => g.map((x) => x.id))).toEqual([['a'], ['b']]);
    });

    test('keeps <= 36 MiB medium banks unpaired when pairMediumBanks is false', () => {
        const MiB = 1024 * 1024;
        const groups = [
            [{estimatedBytes: 70 * MiB, id: '1'}],
            [{estimatedBytes: 40 * MiB, id: '2'}],
            [{estimatedBytes: 36 * MiB, id: '3'}],
            [{estimatedBytes: 35 * MiB, id: '4'}],
            [{estimatedBytes: 2 * MiB, id: '8'}],
            [{estimatedBytes: 2 * MiB, id: '9'}],
            [{estimatedBytes: 2 * MiB, id: '10'}],
        ];
        const paired = pairLargePlainSingleBankGroups(groups, false);
        expect(paired.map((g) => g.map((x) => x.id))).toEqual([
            ['1'],
            ['2'],
            ['3'],
            ['4'],
            ['8', '9'],
            ['10'],
        ]);
    });
});
