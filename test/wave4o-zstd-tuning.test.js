/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {beforeAll, describe, expect, test} from 'vitest';
import {
    compressUsingDict,
    createCCtx,
    createDCtx,
    decompressUsingDict,
    freeCCtx,
    freeDCtx,
    init as initZstd,
} from '../dev/lib/zstd-wasm.js';
import {wrapColumnarContentBlocksRawZstdMbc2Native} from '../ext/js/dictionary/term-bank-wasm-parser.js';

const encoder = new TextEncoder();

/**
 * Builds a deterministic JSON-like UTF-8 payload of the requested size.
 * @param {number} targetBytes
 * @returns {Uint8Array}
 */
function buildSamplePayload(targetBytes) {
    const sample = encoder.encode(
        '["日本語のテスト辞書データ。ひらがな・カタカナ・漢字とEnglish prose repeated for realistic compression."]\n',
    );
    const payload = new Uint8Array(targetBytes);
    for (let offset = 0; offset < payload.byteLength; offset += sample.byteLength) {
        const take = Math.min(sample.byteLength, payload.byteLength - offset);
        payload.set(sample.subarray(0, take), offset);
    }
    return payload;
}

beforeAll(async () => {
    const zstdBytes = await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url));
    const zstdModule = await WebAssembly.compile(zstdBytes);
    await initZstd('/lib/zstd.wasm', zstdModule);
});

describe('Wave 4O Zstd Pareto tuning and CCtx cache', () => {
    test('round-trips >64 KiB payloads at production levels 4, 1, and -3', () => {
        const payload = buildSamplePayload(96 * 1024);
        const cctx = createCCtx();
        const dctx = createDCtx();
        const emptyDict = new Uint8Array(0);
        try {
            for (const level of [4, 1, -3]) {
                const compressed = compressUsingDict(cctx, payload, emptyDict, level);
                expect(compressed.byteLength).toBeGreaterThan(0);
                expect(compressed.byteLength).toBeLessThan(payload.byteLength);
                const restored = decompressUsingDict(dctx, compressed, null, {maxOutputSize: payload.byteLength});
                expect(restored).toStrictEqual(payload);
            }
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });

    test('retains matches beyond 1 MiB within a compact level 4 block', () => {
        // Repeat a hard-to-compress prefix beyond the default 1 MiB window.
        const prefix = new Uint8Array(64 * 1024);
        let seed = 12345;
        for (let i = 0; i < prefix.length; ++i) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            prefix[i] = seed >>> 24;
        }
        const payload = new Uint8Array(1536 * 1024);
        payload.set(prefix);
        payload.set(prefix, payload.length - prefix.length);
        const cctx = createCCtx();
        const dctx = createDCtx();
        try {
            const compressed = compressUsingDict(cctx, payload, new Uint8Array(0), 4);
            expect(compressed.byteLength).toBeLessThan(prefix.length * 1.1);
            const restored = decompressUsingDict(dctx, compressed, null, {maxOutputSize: payload.byteLength});
            expect(Buffer.from(restored).equals(payload)).toBe(true);
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });

    test('switches cleanly across all 5 production dictless CCtx configs on one CCtx', () => {
        const small = buildSamplePayload(8 * 1024);
        const large = buildSamplePayload(96 * 1024);
        const emptyDict = new Uint8Array(0);
        /** @type {Array<{label: string, level: number, data: Uint8Array}>} */
        const configs = [
            {label: '1 small', level: 1, data: small},
            {label: '2 small', level: 2, data: small},
            {label: '1 large', level: 1, data: large},
            {label: '4 large', level: 4, data: large},
            {label: '-3 large', level: -3, data: large},
        ];
        const cctx = createCCtx();
        const dctx = createDCtx();
        try {
            for (let round = 0; round < 2; ++round) {
                for (const {level, data} of configs) {
                    const compressed = compressUsingDict(cctx, data, emptyDict, level);
                    expect(compressed.byteLength).toBeGreaterThan(0);
                    expect(compressed.byteLength).toBeLessThan(data.byteLength);
                    const restored = decompressUsingDict(dctx, compressed, null, {maxOutputSize: data.byteLength});
                    expect(restored).toStrictEqual(data);
                }
            }
        } finally {
            freeCCtx(cctx);
            freeDCtx(dctx);
        }
    });

    test('unpacks valid single-segment raw-block Zstd frames and preserves envelope/limit checks', async () => {
        const parserBytes = await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(parserBytes, {});
        const parserWasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (instance.exports);

        /**
         * @param {Uint8Array} rawPayload
         * @returns {Uint8Array}
         */
        const wrapMbc2Raw = (rawPayload) => {
            const wrapped = wrapColumnarContentBlocksRawZstdMbc2Native(
                parserWasm,
                rawPayload,
                new Uint32Array([0]),
                new Uint32Array([rawPayload.byteLength]),
            );
            expect(wrapped).not.toBeNull();
            if (wrapped === null) { throw new Error('Expected wrapped raw Zstd MBC2 frame'); }
            return wrapped.bytes;
        };

        const dctx = createDCtx();
        try {
            for (const size of [4096, 300 * 1024, 4 * 1024 * 1024]) {
                const payload = buildSamplePayload(size);
                const mbc2 = wrapMbc2Raw(payload);
                const rawFrame = mbc2.subarray(12);

                // With envelope verification.
                const fromMbc2 = decompressUsingDict(dctx, mbc2, null, {verifyEnvelope: true, maxOutputSize: size});
                expect(Buffer.from(fromMbc2).equals(payload)).toBe(true);

                // Without envelope verification (bare raw Zstd frame).
                const fromBare = decompressUsingDict(dctx, rawFrame, null, {maxOutputSize: size});
                expect(Buffer.from(fromBare).equals(payload)).toBe(true);

                // Output size limit must still throw RangeError.
                expect(() => decompressUsingDict(dctx, rawFrame, null, {maxOutputSize: size - 1})).toThrow(RangeError);
                expect(() => decompressUsingDict(dctx, mbc2, null, {verifyEnvelope: true, maxOutputSize: size - 1})).toThrow(RangeError);

                // Corrupted MBC2 envelope must still be rejected.
                if (size === 4096) {
                    const corrupted = new Uint8Array(mbc2);
                    corrupted[corrupted.byteLength - 1] ^= 0xff;
                    let caught = null;
                    try {
                        decompressUsingDict(dctx, corrupted, null, {verifyEnvelope: true, maxOutputSize: size});
                    } catch (error) {
                        caught = error;
                    }
                    expect(caught).toBeInstanceOf(Error);
                    expect(Reflect.get(/** @type {Error} */ (caught), 'envelopeError')).toBe('checksum-mismatch');
                }
            }
        } finally {
            freeDCtx(dctx);
        }
    });
});
