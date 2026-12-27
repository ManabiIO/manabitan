/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {beforeAll, describe, expect, test} from 'vitest';
import {packColumnarContentBlocksNative} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {unpackColumnarContentBlocksToEntries} from '../ext/js/dictionary/term-content-block-store.js';

/** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */
let wasm;
const enc = new TextEncoder();

/**
 * @param {string} rules
 * @param {string} defTags
 * @param {string} termTags
 * @param {Uint8Array|string} glossary
 * @returns {Uint8Array}
 */
function makeMbr6(rules, defTags, termTags, glossary) {
    const r = enc.encode(rules);
    const d = enc.encode(defTags);
    const t = enc.encode(termTags);
    const g = typeof glossary === 'string' ? enc.encode(glossary) : glossary;
    const out = new Uint8Array(4 + r.length + 1 + d.length + 1 + t.length + 1 + g.length);
    out[0] = 0x4d;
    out[1] = 0x42;
    out[2] = 0x52;
    out[3] = 0x36;
    let p = 4;
    out.set(r, p);
    p += r.length;
    out[p++] = 0;
    out.set(d, p);
    p += d.length;
    out[p++] = 0;
    out.set(t, p);
    p += t.length;
    out[p++] = 0;
    out.set(g, p);
    return out;
}

/**
 * @param {Uint8Array[]} entries
 * @param {number} [targetBytes]
 * @param {boolean} [compactDedup]
 * @returns {{packed: NonNullable<ReturnType<typeof packColumnarContentBlocksNative>>, blocks: Uint8Array[]}}
 */
function packEntries(entries, targetBytes = 4 * 1024 * 1024, compactDedup = true) {
    const total = entries.reduce((sum, e) => sum + e.byteLength, 0);
    const source = new Uint8Array(total);
    const contentMeta = new Uint32Array(entries.length * 4);
    const uniqueRowIndexes = new Uint32Array(entries.length);
    let off = 0;
    for (let i = 0; i < entries.length; ++i) {
        source.set(entries[i], off);
        contentMeta[i * 4] = off;
        contentMeta[i * 4 + 1] = entries[i].byteLength;
        contentMeta[i * 4 + 2] = (i * 2654435761) >>> 0;
        contentMeta[i * 4 + 3] = ((i + 13) * 2246822519) >>> 0;
        uniqueRowIndexes[i] = i;
        off += entries[i].byteLength;
    }
    wasm.wasm_reset_heap();
    const packed = packColumnarContentBlocksNative(wasm, {
        source,
        contentMeta,
        uniqueRowIndexes,
        uniqueCount: entries.length,
        useUniqueMeta: true,
        targetBytes,
        compactDedup,
    });
    expect(packed).not.toBeNull();
    if (packed === null) { throw new Error('Expected MBC5 packing to succeed'); }
    const blocks = [];
    for (let b = 0; b < packed.blockUncompressedLengths.length; ++b) {
        const s = packed.blockOffsets[b];
        const l = packed.blockUncompressedLengths[b];
        blocks.push(packed.packedBuffer.subarray(s, s + l));
    }
    return {packed, blocks};
}

describe('MBC5 columnar glossary backrefs and split meta planes', () => {
    beforeAll(async () => {
        const bytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const mod = await WebAssembly.compile(bytes);
        const inst = await WebAssembly.instantiate(mod, {});
        wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (inst.exports));
    });

    test('deduplicates repeated glossaries via 0x07 backrefs including delta >= 128', () => {
        const entries = [];
        for (let i = 0; i < 300; ++i) {
            const gloss = i === 290 ? '["repeated glossary entry payload with extra padding bytes #0"]' : `["unique glossary entry payload with extra padding bytes #${i}"]`;
            entries.push(makeMbr6('v5', `def${i % 4}`, `term${i % 3}`, gloss));
        }
        // Entry 291 repeats entry 0 (delta = 291, 2-byte LEB128!).
        entries.push(makeMbr6('v1', 'defX', 'termY', '["unique glossary entry payload with extra padding bytes #0"]'));

        const {packed, blocks} = packEntries(entries);
        const dv = new DataView(blocks[0].buffer, blocks[0].byteOffset, 24);
        expect(dv.getUint32(0, true)).toBe(0x3543424d);
        expect((dv.getUint32(20, true) & 0x80000000) >>> 0).toBe(0x80000000);

        const unpacked = unpackColumnarContentBlocksToEntries(blocks, packed.blockStartIndexes, entries.length);
        for (let i = 0; i < entries.length; ++i) {
            expect(unpacked.buffer.subarray(unpacked.offsets[i], unpacked.offsets[i] + unpacked.lengths[i])).toEqual(entries[i]);
        }
    });

    test('disables glossary backrefs when any literal glossary begins with 0x07', () => {
        const lit07 = Uint8Array.from([0x07, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46]);
        const entries = [
            makeMbr6('', 'n', '', lit07),
            makeMbr6('v5', 'v', '', '["shared duplicate glossary text"]'),
            makeMbr6('v1', 'adj', '', '["shared duplicate glossary text"]'),
        ];
        const {packed, blocks} = packEntries(entries);
        const dv = new DataView(blocks[0].buffer, blocks[0].byteOffset, 24);
        expect((dv.getUint32(20, true) & 0x80000000) >>> 0).toBe(0);

        const unpacked = unpackColumnarContentBlocksToEntries(blocks, packed.blockStartIndexes, entries.length);
        for (let i = 0; i < entries.length; ++i) {
            expect(unpacked.buffer.subarray(unpacked.offsets[i], unpacked.offsets[i] + unpacked.lengths[i])).toEqual(entries[i]);
        }
    });

    test('packs split meta planes + glossary backrefs across checkpoints and rejects corrupt backrefs', () => {
        const entries = [];
        for (let i = 0; i < 600; ++i) {
            const rules = `r${i % 4}`;
            const defTags = `def-tag-${i % 32}`;
            const termTags = i % 3 === 0 ? '' : `ichi news${i % 10}k`;
            const gloss = i % 5 === 0 ? `["shared-gloss-bucket-with-forty-eight-plus-bytes-${i % 15}"]` : `["unique-gloss-${i}"]`;
            entries.push(makeMbr6(rules, defTags, termTags, gloss));
        }
        const {packed, blocks} = packEntries(entries);
        const dv = new DataView(blocks[0].buffer, blocks[0].byteOffset, 24);
        const flags = dv.getUint32(20, true);
        expect((flags & 0xc0000000) >>> 0).toBe(0xc0000000);

        const unpacked = unpackColumnarContentBlocksToEntries(blocks, packed.blockStartIndexes, entries.length);
        for (let i = 0; i < entries.length; ++i) {
            expect(unpacked.buffer.subarray(unpacked.offsets[i], unpacked.offsets[i] + unpacked.lengths[i])).toEqual(entries[i]);
        }

        // Corrupt a backref byte in entry 0 (which has no prior entry) to verify rejection.
        const corrupt = new Uint8Array(blocks[0]);
        const mtb = dv.getUint32(12, true);
        const mib = dv.getUint32(16, true);
        const cpBytes = Math.ceil(entries.length / 256) * 16;
        const gStart = 24 + mtb + mib + cpBytes;
        const firstEnd = corrupt.indexOf(0, gStart);
        expect(firstEnd).toBeGreaterThan(gStart + 2);
        corrupt[gStart] = 0x07;
        corrupt[gStart + 1] = 0x01;
        corrupt[gStart + 2] = 0x00;
        expect(() => unpackColumnarContentBlocksToEntries([corrupt], packed.blockStartIndexes, entries.length)).toThrow();
    });

    test('disables gloss backrefs while allowing split-meta MBC5 when compactDedup is false', () => {
        const entries = [];
        for (let i = 0; i < 300; ++i) {
            entries.push(makeMbr6(`r${i % 4}`, `def${i % 32}`, `term${i % 10}`, '["repeated-gloss-payload"]'));
        }
        const {packed, blocks} = packEntries(entries, 4 * 1024 * 1024, false);
        const dv = new DataView(blocks[0].buffer, blocks[0].byteOffset, 24);
        expect((dv.getUint32(20, true) & 0x80000000) >>> 0).toBe(0);
        const unpacked = unpackColumnarContentBlocksToEntries(blocks, packed.blockStartIndexes, entries.length);
        for (let i = 0; i < entries.length; ++i) {
            expect(unpacked.buffer.subarray(unpacked.offsets[i], unpacked.offsets[i] + unpacked.lengths[i])).toEqual(entries[i]);
        }
    });
});
