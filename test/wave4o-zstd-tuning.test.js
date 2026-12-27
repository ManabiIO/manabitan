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
