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

    test('keeps the matched prefix when the final partial word differs', () => {
        const prefix = Uint8Array.from({length: 1024}, (_, i) => i % 251);
        const cctx = createCCtx();
        const dctx = createDCtx();
        try {
            // Vary the final mismatch through two complete 8-byte cycles.
            // Dropping the preceding match makes the frame grow by over 30 bytes.
            const lengths = [];
            for (let end = 100; end < 116; ++end) {
                const input = new Uint8Array(prefix.length * 2 + end + 4);
                input.set(prefix);
                input.set(prefix, prefix.length);
                input.set(prefix.subarray(0, end), prefix.length * 2);
                input.fill(0x21, input.length - 4);
                const frame = compressUsingDict(cctx, input, new Uint8Array(0), 1);
                const restored = decompressUsingDict(dctx, frame, null, {maxOutputSize: input.length});
                expect(Buffer.from(restored).equals(input)).toBe(true);
                lengths.push(frame.length);
            }
            expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThan(8);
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
});
