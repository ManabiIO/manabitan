/*
 * Copyright (C) 2026 Manabitan Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {beforeEach, describe, expect, test, vi} from 'vitest';

const mockState = vi.hoisted(() => ({
    createModule: vi.fn(),
}));

vi.mock('../dev/lib/zstd-simd-module.js', () => ({
    default: mockState.createModule,
}));

describe('zstd wasm wrapper', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
    });

    test('compresses into a prefixed retained buffer with a raw dictionary', async () => {
        const module = createMockModule();
        mockState.createModule.mockResolvedValue(module);
        const {compressUsingDictWithPrefix, freeCCtx, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        const result = compressUsingDictWithPrefix(
            17,
            new Uint8Array([1, 2, 3]),
            new Uint8Array([7, 8]),
            4,
            1,
        );

        expect([...result]).toEqual([0, 0, 0, 0, 9, 10, 11]);
        expect(module._ZSTD_compress_usingDict).toHaveBeenCalledOnce();
        const [context, destination, destinationSize, source, sourceSize, dictionary, dictionarySize, level] =
            module._ZSTD_compress_usingDict.mock.calls[0];
        expect({context, destinationSize, sourceSize, dictionarySize, level}).toEqual({
            context: 17,
            destinationSize: 64,
            sourceSize: 3,
            dictionarySize: 2,
            level: 1,
        });
        expect([...module.HEAPU8.subarray(source, source + sourceSize)]).toEqual([1, 2, 3]);
        expect([...module.HEAPU8.subarray(dictionary, dictionary + dictionarySize)]).toEqual([7, 8]);
        expect([...module.HEAPU8.subarray(destination, destination + 3)]).toEqual([9, 10, 11]);

        freeCCtx(17);
        expect(module._free).toHaveBeenCalledTimes(3);
        expect(module._ZSTD_freeCCtx).toHaveBeenCalledWith(17);
    });

    test('gathers discontiguous spans directly into the retained source buffer', async () => {
        const module = createMockModule();
        mockState.createModule.mockResolvedValue(module);
        const {compressSpansUsingDictWithPrefix, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        const result = compressSpansUsingDictWithPrefix(
            23,
            new Uint8Array([20, 21, 22, 23, 24]),
            new Uint32Array([1, 4]),
            new Uint32Array([2, 1]),
            3,
            new Uint8Array([30, 31]),
            2,
            1,
        );

        const source = module._ZSTD_compress_usingDict.mock.calls[0][3];
        expect([...module.HEAPU8.subarray(source, source + 3)]).toEqual([21, 22, 24]);
        expect([...result]).toEqual([0, 0, 9, 10, 11]);
    });

    test('can release span sources before finishing prepared compression', async () => {
        const module = createMockModule();
        mockState.createModule.mockResolvedValue(module);
        const {finishPreparedSpanCompression, init, prepareSpanCompression} = await import('../dev/lib/zstd-wasm.js');
        await init();
        const sourceBytes = new Uint8Array([20, 21, 22, 23, 24]);

        const prepared = prepareSpanCompression(
            23,
            sourceBytes,
            new Uint32Array([1, 4]),
            new Uint32Array([2, 1]),
            3,
            new Uint8Array([30, 31]),
            2,
            1,
        );
        sourceBytes.fill(0);
        const result = finishPreparedSpanCompression(prepared);

        const compressedSource = module._ZSTD_compress_usingDict.mock.calls[0][3];
        expect([...module.HEAPU8.subarray(compressedSource, compressedSource + 3)]).toEqual([21, 22, 24]);
        expect([...result]).toEqual([0, 0, 9, 10, 11]);
    });

    test('gathers contiguous and discontiguous source runs without changing byte order', async () => {
        const module = createMockModule();
        mockState.createModule.mockResolvedValue(module);
        const {compressSpansUsingDictWithPrefix, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        compressSpansUsingDictWithPrefix(
            23,
            new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17]),
            new Uint32Array([1, 3, 6, 7]),
            new Uint32Array([2, 2, 1, 1]),
            6,
            new Uint8Array([30, 31]),
            0,
            1,
        );

        const source = module._ZSTD_compress_usingDict.mock.calls[0][3];
        expect([...module.HEAPU8.subarray(source, source + 6)]).toEqual([11, 12, 13, 14, 16, 17]);
    });

    test('writes a native integrity envelope before copying compressed bytes', async () => {
        const module = createMockModule();
        mockState.createModule.mockResolvedValue(module);
        const {compressUsingDictWithPrefix, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        const result = compressUsingDictWithPrefix(
            17,
            new Uint8Array([1, 2, 3]),
            new Uint8Array([7, 8]),
            12,
            1,
            true,
        );

        expect(module._manabitan_write_block_envelope).toHaveBeenCalledOnce();
        expect([...result.subarray(0, 4)]).toEqual([0x4d, 0x42, 0x43, 0x32]);
        expect([...result.subarray(12)]).toEqual([9, 10, 11]);
    });

    test('rejects native integrity envelopes with the wrong prefix size', async () => {
        const module = createMockModule();
        mockState.createModule.mockResolvedValue(module);
        const {compressUsingDictWithPrefix, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        expect(() => compressUsingDictWithPrefix(
            17,
            new Uint8Array([1]),
            new Uint8Array([2]),
            4,
            1,
            true,
        )).toThrow('requires a 12-byte prefix');
        expect(module._manabitan_write_block_envelope).not.toHaveBeenCalled();
    });

    test('releases a plain-compression source when destination allocation fails', async () => {
        const module = createMockModule({allocations: [16, 0]});
        mockState.createModule.mockResolvedValue(module);
        const {compress, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        expect(() => compress(new Uint8Array([1, 2, 3]))).toThrow('destination buffer');
        expect(module._free).toHaveBeenCalledOnce();
        expect(module._free).toHaveBeenCalledWith(16);
    });

    test('rejects a frame above maxOutputSize before destination allocation', async () => {
        const module = createMockModule({frameContentSize: 4096});
        mockState.createModule.mockResolvedValue(module);
        const {decompress, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        expect(() => decompress(new Uint8Array([1, 2]), {defaultHeapSize: 128, maxOutputSize: 1024}))
            .toThrow('exceeds configured output limit');
        expect(module._malloc).toHaveBeenCalledTimes(1);
        expect(module._malloc).toHaveBeenCalledWith(2);
        expect(module._ZSTD_decompress).not.toHaveBeenCalled();
        expect(module._free).toHaveBeenCalledOnce();
    });

    test('releases decompression buffers when dictionary allocation fails', async () => {
        const module = createMockModule({allocations: [16, 40, 0]});
        mockState.createModule.mockResolvedValue(module);
        const {decompressUsingDict, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        expect(() => decompressUsingDict(29, new Uint8Array([1, 2]), new Uint8Array([3]))).toThrow('dictionary buffer');
        expect(module._free.mock.calls.map(
            /**
             * @param {[number]} args
             * @returns {number}
             */
            ([pointer]) => pointer,
        )).toEqual([40, 16]);
    });

    test('can retry a retained context after a growth allocation fails', async () => {
        const module = createMockModule({allocations: [16, 80, 160, 0, 240]});
        mockState.createModule.mockResolvedValue(module);
        const {compressUsingDict, init} = await import('../dev/lib/zstd-wasm.js');
        await init();

        expect(compressUsingDict(31, new Uint8Array(2), new Uint8Array([1]), 1)).toHaveLength(3);
        expect(() => compressUsingDict(31, new Uint8Array(65), new Uint8Array([1]), 1)).toThrow('source buffer');
        expect(compressUsingDict(31, new Uint8Array(2), new Uint8Array([1]), 1)).toHaveLength(3);
        expect(module._malloc).toHaveBeenCalledTimes(5);
    });

    test('uses the fast dictless ZSTD_compress2 context for negative level -1 and caches setup across batches', async () => {
        const module = createMockModule();
        module._ZSTD_CCtx_reset = vi.fn(() => 0);
        module._ZSTD_CCtx_setParameter = vi.fn(() => 0);
        module._ZSTD_compressCCtx = vi.fn((context, destination) => {
            module.HEAPU8.set([1, 2, 3], destination);
            return 3;
        });
        module._ZSTD_compress2 = vi.fn((context, destination) => {
            module.HEAPU8.set([4, 5, 6], destination);
            return 3;
        });
        mockState.createModule.mockResolvedValue(module);
        const {
            finishPreparedBatchSpanCompression,
            init,
            prepareBatchSpanCompression,
        } = await import('../dev/lib/zstd-wasm.js');
        await init();

        const source = new Uint8Array([10, 20, 30, 40]);
        const offsets = new Uint32Array([0, 2]);
        const lengths = new Uint32Array([2, 2]);
        const blocks = new Uint32Array([2, 2]);
        const emptyDict = new Uint8Array(0);

        const p1 = prepareBatchSpanCompression(41, source, offsets, lengths, blocks, emptyDict, 12, -1, true);
        const r1 = finishPreparedBatchSpanCompression(p1);
        expect(r1.blockCompressedLengths).toEqual(new Uint32Array([15, 15]));
        expect(module._ZSTD_CCtx_reset).toHaveBeenCalledTimes(1);
        expect(module._ZSTD_compress2).toHaveBeenCalledTimes(2);
        expect(module._ZSTD_compressCCtx).not.toHaveBeenCalled();

        const p2 = prepareBatchSpanCompression(41, source, offsets, lengths, blocks, emptyDict, 12, -1, true);
        finishPreparedBatchSpanCompression(p2);
        expect(module._ZSTD_CCtx_reset).toHaveBeenCalledTimes(1);
        expect(module._ZSTD_compress2).toHaveBeenCalledTimes(4);

        const p3 = prepareBatchSpanCompression(41, source, offsets, lengths, blocks, emptyDict, 12, 1, true);
        finishPreparedBatchSpanCompression(p3);
        expect(module._ZSTD_compressCCtx).toHaveBeenCalledTimes(2);
    });

    test('distinguishes ZSTD_CONTENTSIZE_ERROR, unknown size, >=2^63, and 0-byte frames', async () => {
        /**
         * @param {import('core').SafeAny} module
         * @returns {Promise<typeof import('../dev/lib/zstd-wasm.js').decompress>}
         */
        const loadDecompress = async (module) => {
            vi.resetModules();
            mockState.createModule.mockResolvedValue(module);
            const mod = await import('../dev/lib/zstd-wasm.js');
            await mod.init();
            return mod.decompress;
        };

        // -2n (ZSTD_CONTENTSIZE_ERROR) must report invalid frame content size even with maxOutputSize set.
        const errModule = createMockModule({frameContentSize: -2n});
        const decompressErr = await loadDecompress(errModule);
        expect(() => decompressErr(new Uint8Array([1, 2]), {maxOutputSize: 1024}))
            .toThrow('Invalid Zstd frame content size: -2');
        expect(errModule._ZSTD_decompress).not.toHaveBeenCalled();

        // >= 2^63 (negative i64 other than -1n/-2n) must be rejected before destination allocation.
        const hugeModule = createMockModule({frameContentSize: -9223372036854775808n});
        const decompressHuge = await loadDecompress(hugeModule);
        expect(() => decompressHuge(new Uint8Array([1, 2]), {defaultHeapSize: 1024, maxOutputSize: 1024}))
            .toThrow('exceeds configured output limit 1024');
        expect(hugeModule._malloc).toHaveBeenCalledTimes(1);
        expect(hugeModule._ZSTD_decompress).not.toHaveBeenCalled();

        // -1n (ZSTD_CONTENTSIZE_UNKNOWN) clamps defaultHeapSize to maxOutputSize instead of throwing.
        const unknownModule = createMockModule({frameContentSize: -1n});
        unknownModule._ZSTD_decompress = vi.fn((destination) => {
            unknownModule.HEAPU8.set([7, 8], destination);
            return 2;
        });
        const decompressUnknown = await loadDecompress(unknownModule);
        expect([...decompressUnknown(new Uint8Array([1, 2]), {maxOutputSize: 1024})]).toEqual([7, 8]);
        expect(unknownModule._ZSTD_decompress).toHaveBeenCalledWith(expect.any(Number), 1024, expect.any(Number), 2);

        // 0n (valid empty frame) allocates a 1-byte sentinel buffer, passes dstCapacity=0, and returns empty Uint8Array.
        const emptyModule = createMockModule({frameContentSize: 0n});
        const decompressEmpty = await loadDecompress(emptyModule);
        const empty = decompressEmpty(new Uint8Array([1, 2]), {maxOutputSize: 1024});
        expect(empty).toBeInstanceOf(Uint8Array);
        expect(empty.byteLength).toBe(0);
        expect(emptyModule._ZSTD_decompress).toHaveBeenCalledWith(expect.any(Number), 0, expect.any(Number), 2);
    });
});

/**
 * @param {{allocations?: number[], frameContentSize?: number|bigint}} [options]
 * @returns {import('core').SafeAny}
 */
function createMockModule({allocations = [], frameContentSize = 3} = {}) {
    const heap = new Uint8Array(4096);
    let nextPointer = 512;
    const allocationQueue = [...allocations];
    const malloc = vi.fn((size) => {
        if (allocationQueue.length > 0) { return allocationQueue.shift(); }
        const pointer = nextPointer;
        nextPointer += Math.max(size, 1) + 16;
        return pointer;
    });
    return {
        HEAPU8: heap,
        _free: vi.fn(),
        _malloc: malloc,
        _ZSTD_compress: vi.fn((destination) => {
            heap.set([9, 10, 11], destination);
            return 3;
        }),
        _ZSTD_compressBound: vi.fn(() => 64),
        _ZSTD_compress_usingDict: vi.fn((context, destination) => {
            heap.set([9, 10, 11], destination);
            return 3;
        }),
        _ZSTD_createCCtx: vi.fn(() => 17),
        _ZSTD_createDCtx: vi.fn(() => 19),
        _ZSTD_decompress: vi.fn(() => 0),
        _ZSTD_decompress_usingDict: vi.fn(() => 0),
        _ZSTD_freeCCtx: vi.fn(() => 0),
        _ZSTD_freeDCtx: vi.fn(() => 0),
        _ZSTD_getFrameContentSize: vi.fn(() => frameContentSize),
        _ZSTD_isError: vi.fn(() => 0),
        _manabitan_write_block_envelope: vi.fn((destination, length) => {
            if (length <= 12) { return 0; }
            heap.set([0x4d, 0x42, 0x43, 0x32], destination);
            return 1;
        }),
    };
}
