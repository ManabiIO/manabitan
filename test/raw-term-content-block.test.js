/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {describe, expect, test} from 'vitest';
import {
    createRawTermContentBlockDictName,
    createRawTermContentCompactBlockDictName,
    createRawTermContentInlineBlockDictName,
    decodeRawTermContentBlockReference,
    decodeRawTermContentCompactBlockReference,
    decodeRawTermContentInlineBlockOffset,
    encodeRawTermContentBlockReference,
    encodeRawTermContentCompactBlockReference,
    getRawTermContentBlockCompressionDictName,
    getRawTermContentBlockReferenceBytes,
    isRawTermContentInlineBlockDictName,
    RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES,
    RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES,
    RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE,
    RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES,
    writeRawTermContentBlockReference,
    writeRawTermContentCompactBlockReference,
} from '../ext/js/dictionary/raw-term-content.js';

describe('raw term content block references', () => {
    test('round trips safe offsets and lengths', () => {
        const bytes = encodeRawTermContentBlockReference(Number.MAX_SAFE_INTEGER - 12345, 12345, 2_000_000, 4567, 890);

        expect(bytes).toHaveLength(RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES);
        expect(decodeRawTermContentBlockReference(bytes)).toStrictEqual({
            blockOffset: Number.MAX_SAFE_INTEGER - 12345,
            blockCompressedLength: 12345,
            blockUncompressedLength: 2_000_000,
            entryOffset: 4567,
            entryLength: 890,
        });
    });

    test('rejects a legacy reference whose compressed block end is not safely representable', () => {
        // Corrupt valid bytes so this exercises decoding, not encoder validation.
        const bytes = encodeRawTermContentBlockReference(Number.MAX_SAFE_INTEGER - 1, 1, 2, 0, 1);
        new DataView(bytes.buffer).setBigUint64(4, BigInt(Number.MAX_SAFE_INTEGER), true);
        expect(decodeRawTermContentBlockReference(bytes)).toBeNull();
    });

    test('keeps the existing little-endian uint64 offset layout', () => {
        const bytes = encodeRawTermContentBlockReference(0x100000002, 1, 2, 0, 1);
        expect([...bytes.subarray(4, 12)]).toStrictEqual([2, 0, 0, 0, 1, 0, 0, 0]);
    });

    test('writes references directly into a shared slab', () => {
        const slab = new Uint8Array(RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES * 2);
        const view = new DataView(slab.buffer, slab.byteOffset, slab.byteLength);
        writeRawTermContentBlockReference(view, 0, 10, 20, 100, 0, 40);
        writeRawTermContentBlockReference(view, RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES, 30, 40, 200, 50, 60);

        expect(decodeRawTermContentBlockReference(slab.subarray(0, RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES))).toStrictEqual({
            blockOffset: 10,
            blockCompressedLength: 20,
            blockUncompressedLength: 100,
            entryOffset: 0,
            entryLength: 40,
        });
        expect(decodeRawTermContentBlockReference(slab.subarray(RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES))).toStrictEqual({
            blockOffset: 30,
            blockCompressedLength: 40,
            blockUncompressedLength: 200,
            entryOffset: 50,
            entryLength: 60,
        });
    });

    test('rejects malformed and out-of-bounds references', () => {
        const malformed = encodeRawTermContentBlockReference(10, 20, 100, 80, 20);
        malformed[0] = 0;
        expect(decodeRawTermContentBlockReference(malformed)).toBeNull();

        const outOfBounds = encodeRawTermContentBlockReference(10, 20, 100, 80, 20);
        new DataView(outOfBounds.buffer).setUint32(24, 21, true);
        expect(decodeRawTermContentBlockReference(outOfBounds)).toBeNull();
    });

    test('encodes the optional zstd dictionary in the storage name', () => {
        expect(createRawTermContentBlockDictName(null)).toBe('raw-block-v1');
        expect(createRawTermContentBlockDictName('jmdict')).toBe('raw-block-v1:jmdict');
        expect(getRawTermContentBlockCompressionDictName('raw-block-v1')).toBeNull();
        expect(getRawTermContentBlockCompressionDictName('raw-block-v1:jmdict')).toBe('jmdict');
        expect(createRawTermContentCompactBlockDictName(null)).toBe('raw-block-v2');
        expect(createRawTermContentCompactBlockDictName('jmdict')).toBe('raw-block-v2:jmdict');
        expect(getRawTermContentBlockCompressionDictName('raw-block-v2')).toBeNull();
        expect(getRawTermContentBlockCompressionDictName('raw-block-v2:jmdict')).toBe('jmdict');
        expect(getRawTermContentBlockCompressionDictName('raw-v2')).toBeUndefined();
    });

    test('selects reference width from the block version regardless of codec suffix', () => {
        expect(getRawTermContentBlockReferenceBytes('raw-block-v1')).toBe(RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v1:jmdict')).toBe(RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v1:unknown-codec')).toBe(RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v2')).toBe(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v2:jmdict')).toBe(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v2:unknown-codec')).toBe(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v2:')).toBe(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v3')).toBe(4);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v3:jmdict')).toBe(4);
        expect(getRawTermContentBlockReferenceBytes('raw-block-v4:jmdict')).toBeUndefined();
        expect(getRawTermContentBlockReferenceBytes('raw-v2')).toBeUndefined();
        expect(getRawTermContentBlockReferenceBytes('')).toBeUndefined();
    });

    test('round trips compact references with uint64 offsets', () => {
        const bytes = encodeRawTermContentCompactBlockReference(
            Number.MAX_SAFE_INTEGER - 123,
            123,
            2_000_000,
            456,
        );

        expect(bytes).toHaveLength(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
        expect(decodeRawTermContentCompactBlockReference(bytes, 789)).toStrictEqual({
            blockOffset: Number.MAX_SAFE_INTEGER - 123,
            blockCompressedLength: 123,
            blockUncompressedLength: 2_000_000,
            entryOffset: 456,
            entryLength: 789,
        });
    });

    test('writes compact references into a slab and rejects out-of-bounds content', () => {
        const slab = new Uint8Array(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES * 2);
        const view = new DataView(slab.buffer);
        writeRawTermContentCompactBlockReference(view, 0, 10, 20, 100, 5);
        writeRawTermContentCompactBlockReference(view, RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES, 30, 40, 200, 50);

        expect(decodeRawTermContentCompactBlockReference(
            slab.subarray(0, RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES),
            60,
        )).toMatchObject({blockOffset: 10, entryOffset: 5, entryLength: 60});
        expect(decodeRawTermContentCompactBlockReference(
            slab.subarray(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES),
            151,
        )).toBeNull();
        expect(decodeRawTermContentCompactBlockReference(
            slab.subarray(0, RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES),
            Number.NaN,
        )).toBeNull();
        expect(() => writeRawTermContentCompactBlockReference(
            view,
            Number.NaN,
            10,
            20,
            100,
            5,
        )).toThrow(RangeError);
        expect(() => encodeRawTermContentCompactBlockReference(
            Number.MAX_SAFE_INTEGER,
            1,
            100,
            5,
        )).toThrow(RangeError);
    });

    test('encodes and decodes raw-block-v4 inline block names and offsets', () => {
        expect(createRawTermContentInlineBlockDictName(null)).toBe('raw-block-v4');
        expect(createRawTermContentInlineBlockDictName('jmdict')).toBe('raw-block-v4:jmdict');
        expect(isRawTermContentInlineBlockDictName('raw-block-v4')).toBe(true);
        expect(isRawTermContentInlineBlockDictName('raw-block-v4:jmdict')).toBe(true);
        expect(isRawTermContentInlineBlockDictName('raw-block-v3')).toBe(false);
        expect(getRawTermContentBlockCompressionDictName('raw-block-v4')).toBeNull();
        expect(getRawTermContentBlockCompressionDictName('raw-block-v4:jmdict')).toBe('jmdict');
        expect(getRawTermContentBlockReferenceBytes('raw-block-v4')).toBeUndefined();

        expect(decodeRawTermContentInlineBlockOffset(0)).toStrictEqual({headerOffset: 0, entryOffset: 0});
        expect(decodeRawTermContentInlineBlockOffset(0xfffff)).toStrictEqual({headerOffset: 0, entryOffset: 0xfffff});
        const slot = 123456;
        const entryOffset = 43210;
        const encoded = (slot * RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE) + entryOffset;
        expect(decodeRawTermContentInlineBlockOffset(encoded)).toStrictEqual({
            headerOffset: slot * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES,
            entryOffset,
        });
        expect(decodeRawTermContentInlineBlockOffset(-1)).toBeNull();
        expect(decodeRawTermContentInlineBlockOffset(Number.NaN)).toBeNull();
        expect(decodeRawTermContentInlineBlockOffset(1.5)).toBeNull();
    });
});
