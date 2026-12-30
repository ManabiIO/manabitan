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

import {readFile} from 'node:fs/promises';
import {beforeAll, expect, test, vi} from 'vitest';
import {buildTermLookupFilter, termLookupFilterMayContain} from '../ext/js/dictionary/term-lookup-route.js';
import {decodeLz4LookupKeys} from '../ext/js/dictionary/term-lookup-index.js';
import {createNativePackedLz4RecordFieldsValidator, createNativePackedRunsRestorer} from '../ext/js/dictionary/term-lookup-native-validation.js';
import {encodePrecompressedPackedRecordFieldsNative, packPrecompressedContentSpansNative} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {compressPackedRecordFields, encodePrecompressedPackedRecordFields, restorePackedRecordFieldDeltas} from '../ext/js/dictionary/term-record-packed-fields.js';
import * as zstd from '../ext/js/dictionary/zstd-term-content.js';
import {initializeTermContentZstd, decompressTermContentZstd} from '../ext/js/dictionary/zstd-term-content.js';

const parserWasmAsset = new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url);
const validatorWasmAsset = new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url);
const zstdWasmAsset = new URL('../ext/lib/zstd.wasm', import.meta.url);

/** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */
let wasm;
/** @type {import('../ext/js/dictionary/term-lookup-native-validation.js').NativeValidatePackedLz4RecordFields} */
let validatePackedLz4;
/** @type {import('../ext/js/dictionary/term-lookup-native-validation.js').NativeRestorePackedRuns} */
let restoreRuns;

beforeAll(async () => {
    const [parserBytes, validatorBytes, zstdBytes] = await Promise.all([
        readFile(parserWasmAsset),
        readFile(validatorWasmAsset),
        readFile(zstdWasmAsset),
    ]);
    const [parserModule, validatorModule, zstdModule] = await Promise.all([
        WebAssembly.compile(parserBytes),
        WebAssembly.compile(validatorBytes),
        WebAssembly.compile(zstdBytes),
    ]);
    const [instance, validatorInstance] = await Promise.all([
        WebAssembly.instantiate(parserModule, {}),
        WebAssembly.instantiate(validatorModule, {}),
    ]);
    wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));
    const nativeValidator = createNativePackedLz4RecordFieldsValidator(validatorInstance);
    if (nativeValidator === null) {
        throw new Error('Missing validatePackedLz4RecordFields WASM export');
    }
    validatePackedLz4 = nativeValidator;
    const restorer = createNativePackedRunsRestorer(validatorInstance);
    if (restorer === null) { throw new Error('Missing restorePackedRuns WASM export'); }
    restoreRuns = restorer;
    await initializeTermContentZstd({module: zstdModule, dictionary: new Uint8Array(0)}, {prewarmWorkers: false});
});

test('build_term_lookup_filter WASM matches JS buildTermLookupFilter bit-for-bit', () => {
    const buildNative = wasm.build_term_lookup_filter;
    if (typeof buildNative !== 'function') {
        throw new Error('Missing build_term_lookup_filter WASM export');
    }
    for (const keyCount of [1, 17, 256, 4095, 16384]) {
        const hashes = new Uint32Array(keyCount);
        let state = 0x12345678 ^ keyCount;
        for (let i = 0; i < keyCount; ++i) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            hashes[i] = state;
        }
        const jsFilter = buildTermLookupFilter(hashes);
        expect(jsFilter).not.toBeNull();

        wasm.wasm_reset_heap();
        const totalWords = /** @type {Uint32Array} */ (jsFilter).length;
        const hashesPtr = wasm.wasm_alloc(keyCount * 4);
        const outPtr = wasm.wasm_alloc(totalWords * 4);
        new Uint32Array(wasm.memory.buffer, hashesPtr, keyCount).set(hashes);
        const written = buildNative(hashesPtr, keyCount, outPtr, totalWords);
        expect(written).toBe(totalWords);
        const nativeFilter = new Uint32Array(totalWords);
        nativeFilter.set(new Uint32Array(wasm.memory.buffer, outPtr, totalWords));
        expect(nativeFilter).toEqual(jsFilter);
        for (let i = 0; i < keyCount; ++i) {
            expect(termLookupFilterMayContain(nativeFilter, hashes[i])).toBe(true);
        }
    }
});

test('encodePrecompressedPackedRecordFieldsNative matches JS encoder bit-for-bit across score and length modes', () => {
    const cases = [
        {name: 'uniform-score-u16-lengths', rowCount: 1600, uniqueCount: 1100, lengthBase: 280, scorePeriod: 1},
        {name: 'multi-score-u8-lengths', rowCount: 1200, uniqueCount: 850, lengthBase: 40, scorePeriod: 17},
        {name: 'large-chunk-multi-group', rowCount: 10000, uniqueCount: 7000, lengthBase: 180, scorePeriod: 300},
        {name: 'large-60k-over-192kib-mrf5', rowCount: 60000, uniqueCount: 42000, lengthBase: 1, scorePeriod: 300},
    ];
    for (const {rowCount, uniqueCount, lengthBase, scorePeriod} of cases) {
        const uniqueIndexList = new Uint32Array(rowCount);
        for (let i = 0; i < rowCount; ++i) {
            uniqueIndexList[i] = Math.min(uniqueCount - 1, Math.floor((i * uniqueCount) / rowCount));
        }
        const uniqueLengths = new Uint32Array(uniqueCount);
        for (let u = 0; u < uniqueCount; ++u) {
            uniqueLengths[u] = lengthBase + (u % 100);
        }
        const blockStarts = [0];
        const blockLens = [];
        let cursor = 0;
        while (cursor < uniqueCount) {
            const next = Math.min(uniqueCount, cursor + 2500);
            let sum = 0;
            for (let u = cursor; u < next; ++u) { sum += uniqueLengths[u]; }
            blockStarts.push(next);
            blockLens.push(sum);
            cursor = next;
        }
        const blockStartIndexes = Uint32Array.from(blockStarts);
        const blockUncompressedLengths = Uint32Array.from(blockLens);
        const scoreList = new Int32Array(rowCount);
        for (let i = 0; i < rowCount; ++i) {
            scoreList[i] = scorePeriod === 1 ? -10 : ((i % scorePeriod) - 50) * 10;
        }

        wasm.wasm_reset_heap();
        const params = {rowCount, uniqueIndexList, uniqueLengths, blockStartIndexes, blockUncompressedLengths, scoreList};
        const jsEncoded = encodePrecompressedPackedRecordFields(params);
        const wasmEncoded = encodePrecompressedPackedRecordFieldsNative(wasm, params);
        expect(jsEncoded).not.toBeNull();
        expect(wasmEncoded).not.toBeNull();
        expect(wasmEncoded?.rowCount).toBe(jsEncoded?.rowCount);
        expect(wasmEncoded?.uniqueCount).toBe(jsEncoded?.uniqueCount);
        const expectedMrf5 = jsEncoded?.format === 6 ?
            decompressTermContentZstd(
                jsEncoded.bytes.subarray(20, 20 + new DataView(jsEncoded.bytes.buffer, jsEncoded.bytes.byteOffset, 20).getUint32(16, true)),
                null,
                {maxOutputSize: new DataView(jsEncoded.bytes.buffer, jsEncoded.bytes.byteOffset, 20).getUint32(8, true)},
            ) :
            jsEncoded?.bytes;
        expect(expectedMrf5).toBeInstanceOf(Uint8Array);
        if (wasmEncoded?.format === 6) {
            expect(wasmEncoded.format).toBe(jsEncoded?.format);
            expect(wasmEncoded.hash).toBe(jsEncoded?.hash);
            expect(wasmEncoded.bytes).toEqual(jsEncoded?.bytes);
            const view = new DataView(wasmEncoded.bytes.buffer, wasmEncoded.bytes.byteOffset, 20);
            expect(view.getUint32(0, true)).toBe(0x3646524d);
            expect(view.getUint32(4, true)).toBe(rowCount);
            const rawLen = view.getUint32(8, true);
            const compLen = view.getUint32(16, true);
            const decoded = decompressTermContentZstd(wasmEncoded.bytes.subarray(20, 20 + compLen), null, {maxOutputSize: rawLen});
            expect(decoded).toEqual(expectedMrf5);
        } else if (wasmEncoded?.format === 7) {
            const view = new DataView(wasmEncoded.bytes.buffer, wasmEncoded.bytes.byteOffset, 20);
            expect(view.getUint32(0, true)).toBe(0x3746524d);
            expect(view.getUint32(4, true)).toBe(rowCount);
            const rawLen = view.getUint32(8, true);
            const compLen = view.getUint32(16, true);
            const jsDecoded = decodeLz4LookupKeys(wasmEncoded.bytes.subarray(20, 20 + compLen), rawLen);
            expect(jsDecoded).toEqual(expectedMrf5);

            const validated = validatePackedLz4(wasmEncoded.bytes, rowCount, wasmEncoded.hash);
            expect(validated).not.toBeNull();
            expect(validated && 'mrf5Bytes' in validated ? validated.mrf5Bytes : null).toEqual(expectedMrf5);
            expect(validated && 'runEnds' in validated ? validated.runEnds[validated.runEnds.length - 1] : 0).toBe(rowCount);

            const badHash = validatePackedLz4(wasmEncoded.bytes, rowCount, (wasmEncoded.hash ^ 1) >>> 0);
            expect(badHash).toEqual({checksumMismatch: true});
        } else {
            expect(wasmEncoded?.format).toBe(5);
            expect(wasmEncoded?.bytes).toEqual(expectedMrf5);
        }
    }
});

test('packPrecompressedContentSpansNative matches JS packing across contiguous and fragmented slabs', () => {
    for (const fragmented of [false, true]) {
        const uniqueCount = 40;
        const contentMeta = new Uint32Array(uniqueCount * 4);
        const uniqueRowIndexes = new Uint32Array(uniqueCount);
        let offset = 0;
        for (let u = 0; u < uniqueCount; ++u) {
            uniqueRowIndexes[u] = u;
            const length = 128 + (u % 5) * 17;
            contentMeta[u * 4] = offset;
            contentMeta[u * 4 + 1] = length;
            contentMeta[u * 4 + 2] = (u * 2654435761) >>> 0;
            contentMeta[u * 4 + 3] = ((u + 17) * 2246822519) >>> 0;
            offset += length + (fragmented ? 4 : 0);
        }
        wasm.wasm_reset_heap();
        const packed = packPrecompressedContentSpansNative(wasm, {
            contentMeta,
            uniqueRowIndexes,
            uniqueCount,
            useUniqueMeta: true,
            sourceByteLength: offset + 16,
            targetBytes: 1024,
            runCapacity: fragmented ? 4 : 16,
        });
        expect(packed).not.toBeNull();
        expect(packed?.uniqueLengths.length).toBe(uniqueCount);
        expect(packed?.uniqueHash1s.length).toBe(uniqueCount);
        expect(packed?.uniqueHash2s.length).toBe(uniqueCount);
        expect(packed?.blockUncompressedLengths.reduce((sum, n) => sum + n, 0)).toBe(packed?.uncompressedBytes);
        expect(packed?.blockStartIndexes[0]).toBe(0);
        expect(packed?.blockStartIndexes[packed.blockStartIndexes.length - 1]).toBe(uniqueCount);
        if (fragmented) {
            expect(packed?.spanOffsets.length).toBe(uniqueCount);
            expect(packed?.spanLengths).toBe(packed?.uniqueLengths);
            expect(packed?.spanBlockStarts).toBe(packed?.blockStartIndexes);
        } else {
            expect(packed?.spanOffsets.length).toBe(packed?.blockUncompressedLengths.length);
            expect(packed?.spanLengths).toEqual(packed?.blockUncompressedLengths);
        }
    }
});

test('packed record fields and content span packers reject invalid bounds and 32-bit row-index overflow', () => {
    const rowCount = 600;
    const uniqueCount = 400;
    const uniqueIndexList = new Uint32Array(rowCount);
    const uniqueLengths = new Uint32Array(uniqueCount).fill(32);
    const scoreList = new Int32Array(rowCount);
    for (let i = 0; i < rowCount; ++i) { uniqueIndexList[i] = i % uniqueCount; }

    // Block starts that do not span [0, uniqueCount] must be rejected by both JS and WASM.
    for (const badStarts of [
        new Uint32Array([1, uniqueCount]),
        new Uint32Array([0, uniqueCount - 1]),
    ]) {
        const params = {
            rowCount,
            uniqueIndexList,
            uniqueLengths,
            blockStartIndexes: badStarts,
            blockUncompressedLengths: new Uint32Array([uniqueCount * 32]),
            scoreList,
        };
        expect(encodePrecompressedPackedRecordFields(params)).toBeNull();
        wasm.wasm_reset_heap();
        expect(encodePrecompressedPackedRecordFieldsNative(wasm, params)).toBeNull();
    }

    // row_idx = 0x40000000 wraps row_idx * 4u to 0 in uint32; WASM must reject it.
    const contentMeta = new Uint32Array([0, 32, 1, 2, 32, 32, 3, 4]);
    wasm.wasm_reset_heap();
    expect(packPrecompressedContentSpansNative(wasm, {
        contentMeta,
        uniqueRowIndexes: new Uint32Array([0x40000000]),
        uniqueCount: 1,
        useUniqueMeta: false,
        sourceByteLength: 128,
        targetBytes: 1024,
        runCapacity: 1,
    })).toBeNull();

    // Short uniqueRowIndexes array must be rejected before copying to WASM.
    wasm.wasm_reset_heap();
    expect(packPrecompressedContentSpansNative(wasm, {
        contentMeta,
        uniqueRowIndexes: new Uint32Array([0]),
        uniqueCount: 2,
        useUniqueMeta: false,
        sourceByteLength: 128,
        targetBytes: 1024,
        runCapacity: 1,
    })).toBeNull();
});

test('native packed helpers restore wasm heap pointer and wasm_alloc_no_grow never grows memory', () => {
    const getHeapPtr = wasm.wasm_get_heap_ptr;
    const allocNoGrow = wasm.wasm_alloc_no_grow;
    if (typeof getHeapPtr !== 'function' || typeof allocNoGrow !== 'function') {
        throw new Error('Missing wasm_get_heap_ptr or wasm_alloc_no_grow export');
    }
    wasm.wasm_reset_heap();
    const initialHeap = getHeapPtr();
    const contentMeta = new Uint32Array([0, 64, 1, 2, 64, 64, 3, 4]);
    const packed = packPrecompressedContentSpansNative(wasm, {
        contentMeta,
        uniqueRowIndexes: new Uint32Array([0, 1]),
        uniqueCount: 2,
        useUniqueMeta: true,
        sourceByteLength: 128,
        targetBytes: 1024,
        runCapacity: 2,
    });
    expect(packed).not.toBeNull();
    expect(getHeapPtr()).toBe(initialHeap);

    const bytesBefore = wasm.memory.buffer.byteLength;
    expect(allocNoGrow(bytesBefore + 65536)).toBe(0);
    expect(wasm.memory.buffer.byteLength).toBe(bytesBefore);
    expect(getHeapPtr()).toBe(initialHeap);
});

test('encodePrecompressedPackedRecordFieldsNative matches JS encoder bit-for-bit with MRF5_FLAG_UNIT_LENGTHS and inline runs > 256', () => {
    const rowCount = 1200;
    const uniqueCount = 1200;
    const uniqueIndexList = new Uint32Array(rowCount);
    const uniqueLengths = new Uint32Array(uniqueCount);
    const scoreList = new Int32Array(rowCount);
    for (let i = 0; i < rowCount; ++i) {
        uniqueIndexList[i] = i;
        uniqueLengths[i] = 1;
        scoreList[i] = (i % 3) * 10;
    }
    const blockStartIndexes = new Uint32Array([0, 600, 1200]);
    const blockUncompressedLengths = new Uint32Array([600, 600]);
    const params = {
        rowCount,
        uniqueIndexList,
        uniqueLengths,
        blockStartIndexes,
        blockUncompressedLengths,
        scoreList,
        inlineBlockOffsets: true,
    };
    wasm.wasm_reset_heap();
    const jsEncoded = encodePrecompressedPackedRecordFields(params);
    const wasmEncoded = encodePrecompressedPackedRecordFieldsNative(wasm, params);
    expect(jsEncoded).not.toBeNull();
    expect(wasmEncoded).not.toBeNull();
    const jsMrf5 = jsEncoded?.format === 6 ?
        decompressTermContentZstd(
            jsEncoded.bytes.subarray(20, 20 + new DataView(jsEncoded.bytes.buffer, jsEncoded.bytes.byteOffset, 20).getUint32(16, true)),
            null,
            {maxOutputSize: new DataView(jsEncoded.bytes.buffer, jsEncoded.bytes.byteOffset, 20).getUint32(8, true)},
        ) :
        jsEncoded?.bytes;
    const wasmMrf5 = wasmEncoded?.format === 6 ?
        decompressTermContentZstd(
            wasmEncoded.bytes.subarray(20, 20 + new DataView(wasmEncoded.bytes.buffer, wasmEncoded.bytes.byteOffset, 20).getUint32(16, true)),
            null,
            {maxOutputSize: new DataView(wasmEncoded.bytes.buffer, wasmEncoded.bytes.byteOffset, 20).getUint32(8, true)},
        ) :
        wasmEncoded?.bytes;
    expect(jsMrf5).toBeInstanceOf(Uint8Array);
    expect(wasmMrf5).toEqual(jsMrf5);
    const header = new DataView(/** @type {Uint8Array} */ (jsMrf5).buffer, /** @type {Uint8Array} */ (jsMrf5).byteOffset, 28);
    expect((header.getUint32(16, true) & 64) !== 0).toBe(true); // MRF5_FLAG_UNIT_LENGTHS
    expect((header.getUint32(16, true) & 16) === 0).toBe(true); // mutually exclusive with U8_LENGTHS
    expect((header.getUint32(16, true) & 32) !== 0).toBe(true); // MRF5_FLAG_INLINE_BLOCK_RUNS
    expect(header.getUint32(24, true)).toBe(2); // two 600-row inline runs (lifted > 256 cap)
});

test('MRF6 delta runs preserve backward references, block transitions and score columns in both encoders', () => {
    const rowCount = 4096;
    const uniqueCount = 3072;
    // Each group advances three entries, then points into the previous group.
    const uniqueIndexList = Uint32Array.from({length: rowCount}, (_, i) => {
        const base = Math.floor(i / 4) * 3;
        return i % 4 === 3 ? Math.max(0, base - 1) : base + i % 4;
    });
    const params = {
        rowCount,
        uniqueIndexList,
        uniqueLengths: new Uint32Array(uniqueCount).fill(1),
        blockStartIndexes: new Uint32Array([0, 1536, uniqueCount]),
        blockUncompressedLengths: new Uint32Array([16384, 16384]),
        scoreList: Int32Array.from({length: rowCount}, (_, i) => i % 3),
        inlineBlockOffsets: true,
    };
    wasm.wasm_reset_heap();
    const encoded = encodePrecompressedPackedRecordFields(params);
    expect(encodePrecompressedPackedRecordFieldsNative(wasm, params)).toEqual(encoded);
    if (encoded?.format !== 6) { throw new Error('Expected a compressed MRF6 frame'); }
    const frame = new Uint32Array(encoded.bytes.buffer, encoded.bytes.byteOffset, 5);
    const raw = decompressTermContentZstd(encoded.bytes.subarray(20, 20 + frame[4]), null, {maxOutputSize: frame[2]});
    const words = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    expect(words[4] & 128).toBe(128);
    const runs = 7 + words[2];
    expect([...raw.subarray(runs * 4, runs * 4 + 4)]).toEqual([0, 3, 0, 4]);
    expect(raw[runs * 4 + words[6] * 4]).toBe(5); // Three sequential entries.
    expect(() => restorePackedRecordFieldDeltas(raw.subarray(0, (runs + 2) * 4))).toThrow(/delta runs/u);
    const accelerated = new Uint8Array(raw);
    const restore = vi.fn(restoreRuns);
    expect(() => restorePackedRecordFieldDeltas(accelerated.subarray(0, (runs + 2) * 4), restore)).toThrow(/delta runs/u);
    expect(restore).not.toHaveBeenCalled();
    restorePackedRecordFieldDeltas(accelerated, restore);
    expect(restore).toHaveReturnedWith(true);
    restorePackedRecordFieldDeltas(raw);
    expect(accelerated).toEqual(raw);
    restorePackedRecordFieldDeltas(accelerated, restore);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(words[4] & 128).toBe(0);
    const canonical = new Uint8Array(raw);
    restorePackedRecordFieldDeltas(raw);
    expect(raw).toEqual(canonical);
    const scoreStart = (runs + 2 * words[6]) * 4;
    let row = 0;
    for (let i = 0; i < words[6]; ++i) {
        const start = words[runs + i * 2];
        const run = words[runs + i * 2 + 1];
        for (let k = 0; k <= (run & 0x7fffffff); ++k, ++row) {
            const u = uniqueIndexList[row];
            expect(start + (run >>> 31) * k).toBe(u < 1536 ? u : (1 << 20) + u - 1536);
            expect(words[7 + raw[scoreStart + row]]).toBe(params.scoreList[row]);
        }
    }
    expect(row).toBe(rowCount);
    expect(encoded.bytes.byteLength).toBeLessThan(zstd.compressTermContentZstd(canonical, null, 4).byteLength);
    const compressor = vi.spyOn(zstd, 'compressTermContentZstd').mockImplementationOnce(() => { throw new Error('codec failure'); });
    try {
        expect(compressPackedRecordFields(raw, rowCount, 4)).toBeNull();
        expect(raw).toEqual(canonical);
    } finally {
        compressor.mockRestore();
    }
});

test('native run restoration matches JS across 32-bit wraps and falls back safely on traps', () => {
    const count = 257;
    const input = new Uint8Array(32 + 8 * count);
    new Uint32Array(input.buffer).set([0x3546524d, count, 1, 5, 0xe9, 0, count, 0]);
    // Exercise arbitrary decoded bytes before the normal structural validation.
    let seed = 13;
    for (let i = 32; i < input.length; ++i) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        input[i] = seed >>> 24;
    }
    const expected = new Uint8Array(input);
    restorePackedRecordFieldDeltas(expected);
    const actual = new Uint8Array(input);
    restorePackedRecordFieldDeltas(actual, restoreRuns);
    expect(actual).toEqual(expected);

    const memory = new WebAssembly.Memory({initial: 1});
    const trap = vi.fn(() => { throw new WebAssembly.RuntimeError('trap'); });
    const instance = /** @type {WebAssembly.Instance} */ ({
        exports: {memory, __heap_base: new WebAssembly.Global({value: 'i32'}, 64), restorePackedRuns: trap},
    });
    const fallback = createNativePackedRunsRestorer(instance);
    expect(fallback?.(input.subarray(33))).toBe(false);
    expect(fallback?.(new Uint8Array(memory.buffer))).toBe(false);
    expect(trap).not.toHaveBeenCalled();
    restorePackedRecordFieldDeltas(input, fallback);
    expect(trap).toHaveBeenCalledOnce();
    expect(input).toEqual(expected);
});

test('encodePrecompressedPackedRecordFieldsNative unitLengths fast path matches JS encoder bit-for-bit for OFFSET_RUNS and REF_RUNS', () => {
    const cases = [
        // OFFSET_RUNS with inline block runs > 256
        {
            rowCount: 1200,
            uniqueCount: 1200,
            uniqueIndexList: Uint32Array.from({length: 1200}, (_, i) => i),
            blockStartIndexes: new Uint32Array([0, 600, 1200]),
            blockUncompressedLengths: new Uint32Array([600, 600]),
            scoreList: Int32Array.from({length: 1200}, (_, i) => (i % 4) * 5),
        },
        // REF_RUNS (uniqueCount * 2 <= rowCount)
        {
            rowCount: 1400,
            uniqueCount: 400,
            uniqueIndexList: Uint32Array.from({length: 1400}, (_, i) => i % 400),
            blockStartIndexes: new Uint32Array([0, 200, 400]),
            blockUncompressedLengths: new Uint32Array([200, 200]),
            scoreList: Int32Array.from({length: 1400}, () => 42),
        },
    ];
    for (const c of cases) {
        const params = {
            rowCount: c.rowCount,
            uniqueIndexList: c.uniqueIndexList,
            uniqueLengths: new Uint32Array(c.uniqueCount).fill(1),
            blockStartIndexes: c.blockStartIndexes,
            blockUncompressedLengths: c.blockUncompressedLengths,
            scoreList: c.scoreList,
            inlineBlockOffsets: true,
        };
        wasm.wasm_reset_heap();
        const jsEncoded = encodePrecompressedPackedRecordFields(params);
        const wasmExplicit = encodePrecompressedPackedRecordFieldsNative(wasm, params);
        const wasmUnit = encodePrecompressedPackedRecordFieldsNative(wasm, {...params, unitLengths: true});
        expect(jsEncoded).not.toBeNull();
        expect(wasmUnit).toEqual(jsEncoded);
        expect(wasmUnit).toEqual(wasmExplicit);
    }
});
