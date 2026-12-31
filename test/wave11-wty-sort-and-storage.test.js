/*
 * Copyright (C) 2026  Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';
import {describe, expect, test} from 'vitest';
import {
    consumeLastTermBankWasmParseProfile,
    estimateDenseFormBankRows,
    inflateCompressedTermBankSourcesWasm,
    parseTermBankWithWasmColumnChunks,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';

const wasmPath = fileURLToPath(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url));
const encoder = new TextEncoder();

/**
 * Instantiates term-bank-parser.wasm directly for unit testing exported helpers.
 * @returns {Promise<{exports: Record<string, any>}>}
 */
async function loadParserWasm() {
    const bytes = fs.readFileSync(wasmPath);
    const {instance} = await WebAssembly.instantiate(bytes, {});
    return {exports: /** @type {Record<string, any>} */ (instance.exports)};
}

/**
 * Computes a CRC-32 matching ZIP entries.
 * @param {Uint8Array} bytes
 * @returns {number}
 */
function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.byteLength; ++i) {
        crc ^= bytes[i];
        for (let bit = 0; bit < 8; ++bit) {
            crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Creates a deflated CompressedTermBankSource descriptor for Node tests.
 * @param {string} filename
 * @param {Uint8Array} raw
 * @returns {{bytes: Uint8Array, compressionMethod: 8, compressedSize: number, uncompressedSize: number, signature: number, filename: string}}
 */
function makeCompressedSource(filename, raw) {
    const compressed = new Uint8Array(zlib.deflateRawSync(raw));
    return {
        bytes: compressed,
        compressionMethod: /** @type {const} */ (8),
        compressedSize: compressed.byteLength,
        uncompressedSize: raw.byteLength,
        signature: crc32(raw),
        filename,
    };
}

describe('sort_fused_chunk_rows_by_expression', () => {
    test('stably sorts rows by expression, preserves duplicate order, and renumbers unique content monotonically', async () => {
        const {exports: wasm} = await loadParserWasm();
        wasm.wasm_reset_heap();

        // 100 unique keys ("k00".."k99") inserted in scrambled order, 600 rows
        // so duplicate expressions appear multiple times in non-sorted order.
        const keyCount = 100;
        const rowCount = 600;
        const keyStrings = Array.from({length: keyCount}, (_, i) => `term_${String((i * 37) % keyCount).padStart(3, '0')}`);
        const keyBytes = keyStrings.map((s) => encoder.encode(s));
        const totalKeyBytes = keyBytes.reduce((sum, b) => sum + b.byteLength, 0);

        const stringsPtr = wasm.wasm_alloc(totalKeyBytes);
        const lengthsPtr = wasm.wasm_alloc(keyCount * 2);
        const offsetsPtr = wasm.wasm_alloc(keyCount * 4);
        const exprPtr = wasm.wasm_alloc(rowCount * 4);
        const readPtr = wasm.wasm_alloc(rowCount * 4);
        const readEqPtr = wasm.wasm_alloc(rowCount);
        const seqPtr = wasm.wasm_alloc(rowCount * 4);
        const scorePtr = wasm.wasm_alloc(rowCount * 4);
        const contentMetaPtr = wasm.wasm_alloc(rowCount * 16);
        const uniqueIdxPtr = wasm.wasm_alloc(rowCount * 4);
        const uniqueRowPtr = wasm.wasm_alloc(rowCount * 4);
        const scratchCap = Math.max((keyCount * 18) + 64, (keyCount * 6) + (rowCount * 20) + (rowCount * 4) + 128);
        const scratchPtr = wasm.wasm_alloc(scratchCap);

        const mem = wasm.memory.buffer;
        const stringsView = new Uint8Array(mem, stringsPtr, totalKeyBytes);
        const lengthsView = new Uint16Array(mem, lengthsPtr, keyCount);
        const offsetsView = new Uint32Array(mem, offsetsPtr, keyCount);
        let cursor = 0;
        for (let k = 0; k < keyCount; ++k) {
            stringsView.set(keyBytes[k], cursor);
            offsetsView[k] = cursor;
            lengthsView[k] = keyBytes[k].byteLength;
            cursor += keyBytes[k].byteLength;
        }

        const exprView = new Uint32Array(mem, exprPtr, rowCount);
        const readView = new Uint32Array(mem, readPtr, rowCount);
        const readEqView = new Uint8Array(mem, readEqPtr, rowCount);
        const seqView = new Int32Array(mem, seqPtr, rowCount);
        const scoreView = new Int32Array(mem, scorePtr, rowCount);
        const metaView = new Uint32Array(mem, contentMetaPtr, rowCount * 4);
        const uIdxView = new Uint32Array(mem, uniqueIdxPtr, rowCount);
        const uRowView = new Uint32Array(mem, uniqueRowPtr, rowCount);

        // Assign 200 unique content payloads reused across rows.
        const uniqueCount = 200;
        const origRows = [];
        const seenOldU = new Map();
        let nextOldU = 0;
        for (let r = 0; r < rowCount; ++r) {
            const ek = (r * 29 + 7) % keyCount;
            const rawU = (r * 13) % uniqueCount;
            let u = seenOldU.get(rawU);
            if (typeof u === 'undefined') {
                u = nextOldU++;
                seenOldU.set(rawU, u);
                uRowView[u] = r;
            }
            const score = 1000 - r;
            const meta = [rawU * 100, 10 + (rawU % 7), rawU ^ 0x55aa, rawU * 3];
            exprView[r] = ek;
            readView[r] = ek;
            readEqView[r] = 1;
            seqView[r] = 0;
            scoreView[r] = score;
            metaView[r * 4] = meta[0];
            metaView[r * 4 + 1] = meta[1];
            metaView[r * 4 + 2] = meta[2];
            metaView[r * 4 + 3] = meta[3];
            uIdxView[r] = u;
            origRows.push({origRow: r, expr: keyStrings[ek], score, meta, rawU});
        }
        expect(nextOldU).toBe(uniqueCount);

        const status = wasm.sort_fused_chunk_rows_by_expression(
            stringsPtr,
            totalKeyBytes,
            lengthsPtr,
            offsetsPtr,
            keyCount,
            exprPtr,
            readPtr,
            readEqPtr,
            seqPtr,
            scorePtr,
            contentMetaPtr,
            uniqueIdxPtr,
            uniqueRowPtr,
            uniqueCount,
            rowCount,
            scratchPtr,
            scratchCap,
        );
        expect(status).toBe(1);

        const expected = [...origRows].sort((a, b) => (a.expr < b.expr ? -1 : (a.expr > b.expr ? 1 : a.origRow - b.origRow)));
        let nextNewU = 0;
        const expectedFirstByU = new Map();
        for (let r = 0; r < rowCount; ++r) {
            const ek = exprView[r];
            expect(readView[r]).toBe(ek);
            expect(keyStrings[ek]).toBe(expected[r].expr);
            expect(scoreView[r]).toBe(expected[r].score);
            expect([metaView[r * 4], metaView[r * 4 + 1], metaView[r * 4 + 2], metaView[r * 4 + 3]]).toEqual(expected[r].meta);
            const newU = uIdxView[r];
            if (!expectedFirstByU.has(expected[r].rawU)) {
                expect(newU).toBe(nextNewU);
                expect(uRowView[newU]).toBe(r);
                expectedFirstByU.set(expected[r].rawU, newU);
                ++nextNewU;
            } else {
                expect(newU).toBe(expectedFirstByU.get(expected[r].rawU));
            }
        }
        expect(nextNewU).toBe(uniqueCount);
    });

    test('bails out with 0 and zero mutations when readingEquals has 0 or sequences vary', async () => {
        const {exports: wasm} = await loadParserWasm();
        wasm.wasm_reset_heap();

        const keyCount = 64;
        const rowCount = 512;
        const keyBytes = Array.from({length: keyCount}, (_, i) => encoder.encode(`w_${String(keyCount - i).padStart(2, '0')}`));
        const totalKeyBytes = keyBytes.reduce((sum, b) => sum + b.byteLength, 0);

        const stringsPtr = wasm.wasm_alloc(totalKeyBytes);
        const lengthsPtr = wasm.wasm_alloc(keyCount * 2);
        const offsetsPtr = wasm.wasm_alloc(keyCount * 4);
        const exprPtr = wasm.wasm_alloc(rowCount * 4);
        const readPtr = wasm.wasm_alloc(rowCount * 4);
        const readEqPtr = wasm.wasm_alloc(rowCount);
        const seqPtr = wasm.wasm_alloc(rowCount * 4);
        const scorePtr = wasm.wasm_alloc(rowCount * 4);
        const contentMetaPtr = wasm.wasm_alloc(rowCount * 16);
        const uniqueIdxPtr = wasm.wasm_alloc(rowCount * 4);
        const uniqueRowPtr = wasm.wasm_alloc(rowCount * 4);
        const scratchCap = Math.max((keyCount * 18) + 64, (keyCount * 6) + (rowCount * 20) + (rowCount * 4) + 128);
        const scratchPtr = wasm.wasm_alloc(scratchCap);

        const mem = wasm.memory.buffer;
        const stringsView = new Uint8Array(mem, stringsPtr, totalKeyBytes);
        const lengthsView = new Uint16Array(mem, lengthsPtr, keyCount);
        const offsetsView = new Uint32Array(mem, offsetsPtr, keyCount);
        let cursor = 0;
        for (let k = 0; k < keyCount; ++k) {
            stringsView.set(keyBytes[k], cursor);
            offsetsView[k] = cursor;
            lengthsView[k] = keyBytes[k].byteLength;
            cursor += keyBytes[k].byteLength;
        }
        const exprView = new Uint32Array(mem, exprPtr, rowCount);
        const readView = new Uint32Array(mem, readPtr, rowCount);
        const readEqView = new Uint8Array(mem, readEqPtr, rowCount);
        const seqView = new Int32Array(mem, seqPtr, rowCount);
        const scoreView = new Int32Array(mem, scorePtr, rowCount);
        const uIdxView = new Uint32Array(mem, uniqueIdxPtr, rowCount);
        const uRowView = new Uint32Array(mem, uniqueRowPtr, rowCount);
        for (let r = 0; r < rowCount; ++r) {
            const ek = r % keyCount;
            exprView[r] = ek;
            readView[r] = ek;
            readEqView[r] = 1;
            seqView[r] = 0;
            scoreView[r] = r;
            uIdxView[r] = r;
            uRowView[r] = r;
        }
        const origExpr = Uint32Array.from(exprView);

        // Case 1: readingEquals == 0 at row 17.
        readEqView[17] = 0;
        expect(wasm.sort_fused_chunk_rows_by_expression(
            stringsPtr,
            totalKeyBytes,
            lengthsPtr,
            offsetsPtr,
            keyCount,
            exprPtr,
            readPtr,
            readEqPtr,
            seqPtr,
            scorePtr,
            contentMetaPtr,
            uniqueIdxPtr,
            uniqueRowPtr,
            rowCount,
            rowCount,
            scratchPtr,
            scratchCap,
        )).toBe(0);
        expect([...exprView]).toEqual([...origExpr]);

        // Case 2: non-uniform sequence at row 42.
        readEqView[17] = 1;
        seqView[42] = 7;
        expect(wasm.sort_fused_chunk_rows_by_expression(
            stringsPtr,
            totalKeyBytes,
            lengthsPtr,
            offsetsPtr,
            keyCount,
            exprPtr,
            readPtr,
            readEqPtr,
            seqPtr,
            scorePtr,
            contentMetaPtr,
            uniqueIdxPtr,
            uniqueRowPtr,
            rowCount,
            rowCount,
            scratchPtr,
            scratchCap,
        )).toBe(0);
        expect([...exprView]).toEqual([...origExpr]);
    });
});

describe('fused meta capacity estimators for 2-bank pairs', () => {
    test('estimateDenseFormBankRows sizes dense 2-bank form pairs above 50,000 rows', async () => {
        const rowsPerBank = 25000;
        const makeBank = (/** @type {string} */ prefix) => {
            const rows = Array.from(
                {length: rowsPerBank},
                (_, i) => `["${prefix}_${i}","","","",0,[["n",[["v","${prefix}_${i}"]]]],0,""]`,
            );
            return encoder.encode(`[${rows.join(',')}]`);
        };
        const raw1 = makeBank('a');
        const raw2 = makeBank('b');
        const savedFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response(fs.readFileSync(wasmPath), {status: 200, headers: {'content-type': 'application/wasm'}});
        try {
            const pre = await inflateCompressedTermBankSourcesWasm([
                makeCompressedSource('term_bank_55.json', raw1),
                makeCompressedSource('term_bank_56.json', raw2),
            ], {}, true);
            const estimated = estimateDenseFormBankRows(pre);
            expect(estimated).toBeGreaterThanOrEqual(50000);
        } finally {
            globalThis.fetch = savedFetch;
        }
    });

    test('mixed 2-bank pair parses with zero fused fallbacks', async () => {
        const bigLemmaBody = 'definition text '.repeat(40);
        const lemmaRows = Array.from(
            {length: 1200},
            (_, i) => `["lemma_${i}","","","",0,["${bigLemmaBody}${i}"],0,""]`,
        );
        const formRows = Array.from(
            {length: 25000},
            (_, i) => `["form_${i}","","","",0,[["n",[["v","base_${i % 2000}"]]]],0,""]`,
        );
        const raw1 = encoder.encode(`[${lemmaRows.join(',')}]`);
        const raw2 = encoder.encode(`[${formRows.join(',')}]`);
        const savedFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response(fs.readFileSync(wasmPath), {status: 200, headers: {'content-type': 'application/wasm'}});
        try {
            const pre = await inflateCompressedTermBankSourcesWasm([
                makeCompressedSource('term_bank_35.json', raw1),
                makeCompressedSource('term_bank_36.json', raw2),
            ], {}, true);
            let rowCount = 0;
            await parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, (chunk) => {
                rowCount = chunk.rowCount;
            }, 0, {
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                computeContentHashes: true,
                emitTermByteLists: false,
                mediaHintFastScan: false,
                singleChunk: true,
                validateGlossaryTypes: true,
                prepareLookupIndexes: true,
                precompressTermContentBlocks: true,
                largePlainBalancedBlocks: true,
                experimentalFusedSingleBank: true,
                preloadedSource: pre,
            });
            const profile = consumeLastTermBankWasmParseProfile();
            expect(rowCount).toBe(26200);
            expect(profile?.fusedParseFallbacks).toBe(0);
        } finally {
            globalThis.fetch = savedFetch;
        }
    });
});
