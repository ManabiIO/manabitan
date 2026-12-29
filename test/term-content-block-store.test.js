/*
 * Copyright (C) 2026 Manabitan Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {readFile} from 'node:fs/promises';
import {describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {ByteBoundedLruCache, TermContentBlockImportSession, TermContentBlockStore, unpackColumnarContentBlocksToEntries, wrapCompressedTermContentBlock} from '../ext/js/dictionary/term-content-block-store.js';
import {packColumnarContentBlocksNative} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {TERM_CONTENT_BLOCK_ENVELOPE_BYTES, writeCompressedTermContentBlockEnvelope} from '../ext/js/dictionary/term-content-block-envelope.js';
import {TermContentIntegrityError, TermContentOpfsStore} from '../ext/js/dictionary/term-content-opfs-store.js';
import {
    encodeRawTermContentBlockReference,
    encodeRawTermContentCompactBlockReference,
    RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES,
    RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES,
    RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES,
    writeRawTermContentPackedBlockHeader,
} from '../ext/js/dictionary/raw-term-content.js';
import {beginCompressWrappedTermContentZstdSpansBatch, compressWrappedTermContentZstdBatch, compressWrappedTermContentZstdSpansBatch, decompressTermContentZstd, dispatchTermContentZstdDecodeWorker, getReadyTermContentDecodeWorkerCount} from '../ext/js/dictionary/zstd-term-content.js';

vi.mock('../ext/js/dictionary/zstd-term-content.js', () => ({
    resolveTermContentZstdDictName: () => 'jmdict',
    prewarmTermContentCompression: vi.fn(),
    getReadyTermContentDecodeWorkerCount: vi.fn(() => 0),
    dispatchTermContentZstdDecodeWorker: vi.fn(() => null),
    compressTermContentZstd: (/** @type {Uint8Array} */ bytes) => Uint8Array.from(bytes),
    compressWrappedTermContentZstdBatch: vi.fn(async (/** @type {Uint8Array[]} */ chunks) => ({
        chunks: chunks.map((bytes) => Uint8Array.from(bytes)),
        envelopeMs: 0,
        wrapped: false,
    })),
    compressWrappedTermContentZstdBlocks: vi.fn(async (
        /** @type {Uint32Array} */ lengths,
        /** @type {(index: number) => Uint8Array} */ createBlock,
        /** @type {string|null} */ dictName,
    ) => compressWrappedTermContentZstdBatch(Array.from(lengths, (_, index) => createBlock(index)), dictName)),
    compressWrappedTermContentZstdSpansBatch: vi.fn(async (
        /** @type {Uint8Array} */ source,
        /** @type {Uint32Array} */ offsets,
        /** @type {Uint32Array} */ lengths,
        /** @type {Uint32Array} */ blockStarts,
        /** @type {Uint32Array} */ blockLengths,
    ) => ({
        chunks: Array.from(blockLengths, (blockLength, blockIndex) => {
            const output = new Uint8Array(blockLength);
            let outputOffset = 0;
            for (let i = blockStarts[blockIndex]; i < blockStarts[blockIndex + 1]; ++i) {
                output.set(source.subarray(offsets[i], offsets[i] + lengths[i]), outputOffset);
                outputOffset += lengths[i];
            }
            return output;
        }),
        envelopeMs: 0,
        wrapped: false,
    })),
    beginCompressWrappedTermContentZstdSpansBatch: vi.fn((
        /** @type {Uint8Array} */ source,
        /** @type {Uint32Array} */ offsets,
        /** @type {Uint32Array} */ lengths,
        /** @type {Uint32Array} */ blockStarts,
        /** @type {Uint32Array} */ blockLengths,
    ) => {
        const completion = Promise.resolve({
            chunks: Array.from(blockLengths, (blockLength, blockIndex) => {
                const output = new Uint8Array(blockLength);
                let outputOffset = 0;
                for (let i = blockStarts[blockIndex]; i < blockStarts[blockIndex + 1]; ++i) {
                    output.set(source.subarray(offsets[i], offsets[i] + lengths[i]), outputOffset);
                    outputOffset += lengths[i];
                }
                return output;
            }),
            envelopeMs: 0,
            wrapped: false,
        });
        return {sourceConsumed: completion.then(() => {}), completion};
    }),
    decompressTermContentZstd: vi.fn((
        /** @type {Uint8Array} */ bytes,
        /** @type {string|null} */ _dictName,
        /** @type {{defaultHeapSize?: number, maxOutputSize?: number}} */ options = {},
    ) => {
        if (typeof options.maxOutputSize === 'number' && bytes.byteLength > options.maxOutputSize) {
            throw new RangeError(`Zstd frame output size ${bytes.byteLength} exceeds configured output limit ${options.maxOutputSize}`);
        }
        return Uint8Array.from(bytes);
    }),
}));

/** @typedef {NonNullable<Awaited<ReturnType<TermContentBlockStore['_tryAppendPacked']>>>} TermContentBlockAppendResult */
/** @typedef {NonNullable<ReturnType<TermContentBlockStore['tryBeginAppendSpans']>>} TermContentBlockAppendOperation */

describe('ByteBoundedLruCache', () => {
    test('evicts least-recently-used blocks by bytes', () => {
        const cache = new ByteBoundedLruCache(6);
        cache.set('a', new Uint8Array(3));
        cache.set('b', new Uint8Array(3));
        expect(cache.get('a')).toBeInstanceOf(Uint8Array);

        cache.set('c', new Uint8Array(3));

        expect(cache.get('b')).toBeUndefined();
        expect(cache.get('a')).toBeInstanceOf(Uint8Array);
        expect(cache.get('c')).toBeInstanceOf(Uint8Array);
        expect(cache.bytes).toBe(6);
    });

    test('does not cache a block larger than the budget', () => {
        const cache = new ByteBoundedLruCache(2);
        cache.set('large', new Uint8Array(3));
        expect(cache.size).toBe(0);
        expect(cache.bytes).toBe(0);
    });
});

describe('TermContentBlockImportSession', () => {
    test('forces block mode only after that dictionary selected it', async () => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        const tryAppend = vi.spyOn(store, 'tryAppend')
            .mockResolvedValueOnce({contentOffsets: new Float64Array(0), contentLengths: new Uint32Array(0), contentDictName: 'raw-block-v1', compressedBytes: 0, uncompressedBytes: 0, packMs: 0, compressMs: 0, envelopeMs: 0, referenceMs: 0, opfsAppendMs: 0})
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null);
        const session = new TermContentBlockImportSession(store);

        await session.append('A', [], null);
        await session.append('A', [], null);
        await session.append('B', [], null);

        expect(tryAppend.mock.calls.map((call) => call[2])).toStrictEqual([false, true, false]);
    });

    test('rejects writes after close', async () => {
        const session = new TermContentBlockImportSession(new TermContentBlockStore(new TermContentOpfsStore()));
        session.close();
        await expect(session.append('A', [], null)).rejects.toThrow('closed');
    });

    test('tracks forced block mode for shared-slab appends', async () => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        const tryAppendSpans = vi.spyOn(store, 'tryAppendSpans')
            .mockResolvedValueOnce({contentOffsets: new Float64Array(0), contentLengths: new Uint32Array(0), contentDictName: 'raw-block-v1', compressedBytes: 0, uncompressedBytes: 0, packMs: 0, compressMs: 0, envelopeMs: 0, referenceMs: 0, opfsAppendMs: 0})
            .mockResolvedValueOnce(null);
        const session = new TermContentBlockImportSession(store);
        const source = new Uint8Array([1]);
        const offsets = new Uint32Array([0]);
        const lengths = new Uint32Array([1]);

        await session.appendSpans('A', source, offsets, lengths, null);
        await session.appendSpans('A', source, offsets, lengths, null);

        expect(tryAppendSpans.mock.calls.map((call) => call[4])).toStrictEqual([false, true]);
    });

    test('retries early shared-slab selection after block mode is selected', async () => {
        const storage = {
            contentOffsets: new Float64Array(0),
            contentLengths: new Uint32Array(0),
            contentDictName: 'raw-block-v2:jmdict',
        };
        const operation = {
            storage: Promise.resolve(storage),
            sourceConsumed: Promise.resolve(),
            completion: Promise.resolve({
                ...storage,
                compressedBytes: 0,
                uncompressedBytes: 0,
                packMs: 0,
                compressMs: 0,
                envelopeMs: 0,
                referenceMs: 0,
                opfsAppendMs: 0,
                initialSelectionSavingsMiss: false,
            }),
        };
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        const tryAppendSpans = vi.spyOn(store, 'tryAppendSpans').mockResolvedValue({contentOffsets: new Float64Array(0), contentLengths: new Uint32Array(0), contentDictName: 'raw-block-v2', compressedBytes: 0, uncompressedBytes: 0, packMs: 0, compressMs: 0, envelopeMs: 0, referenceMs: 0, opfsAppendMs: 0});
        const tryBeginAppendSpans = vi.spyOn(store, 'tryBeginAppendSpans')
            .mockReturnValueOnce(null)
            .mockReturnValue(operation);
        const session = new TermContentBlockImportSession(store);
        const source = new Uint8Array(new SharedArrayBuffer(1));
        const offsets = new Uint32Array([0]);
        const lengths = new Uint32Array([1]);

        expect(session.tryBeginAppendSpans('A', source, offsets, lengths, 'jmdict')).toBeNull();
        await session.appendSpans('A', source, offsets, lengths, 'jmdict');
        expect(session.tryBeginAppendSpans('A', source, offsets, lengths, 'jmdict')).toMatchObject({
            ...operation,
            initialSelection: false,
        });
        expect(tryBeginAppendSpans.mock.calls.map((call) => call[4])).toStrictEqual([false, true]);
        expect(tryBeginAppendSpans).toHaveBeenCalledWith(source, offsets, lengths, 'jmdict', true);
    });

    test('keeps forcing blocks after source-driven early selection succeeds', () => {
        /** @type {TermContentBlockAppendOperation} */
        const operation = {
            storage: Promise.resolve({
                contentOffsets: new Float64Array(0),
                contentLengths: new Uint32Array(0),
                contentDictName: 'raw-block-v2:jmdict',
            }),
            sourceConsumed: Promise.resolve(),
            completion: Promise.resolve({
                contentOffsets: new Float64Array(0),
                contentLengths: new Uint32Array(0),
                contentDictName: 'raw-block-v2:jmdict',
                compressedBytes: 0,
                uncompressedBytes: 0,
                packMs: 0,
                compressMs: 0,
                envelopeMs: 0,
                referenceMs: 0,
                opfsAppendMs: 0,
                initialSelectionSavingsMiss: false,
            }),
        };
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        const tryBeginAppendSpans = vi.spyOn(store, 'tryBeginAppendSpans').mockReturnValue(operation);
        const session = new TermContentBlockImportSession(store);
        const source = new Uint8Array(new SharedArrayBuffer(1));
        const offsets = new Uint32Array([0]);
        const lengths = new Uint32Array([1]);

        expect(session.tryBeginAppendSpans('A', source, offsets, lengths, 'jmdict')).toMatchObject({
            ...operation,
            initialSelection: true,
        });
        expect(session.tryBeginAppendSpans('A', source, offsets, lengths, 'jmdict')).toMatchObject({
            ...operation,
            initialSelection: false,
        });
        expect(tryBeginAppendSpans.mock.calls.map((call) => call[4])).toStrictEqual([false, true]);
    });
});

describe('TermContentBlockStore', () => {
    test.each([
        {sourceBytes: void 0, eligible: false},
        {sourceBytes: null, eligible: false},
        {sourceBytes: -1, eligible: false},
        {sourceBytes: Number.NaN, eligible: false},
        {sourceBytes: Number.POSITIVE_INFINITY, eligible: false},
        {sourceBytes: Number.MAX_SAFE_INTEGER + 1, eligible: false},
        {sourceBytes: 1024 ** 3 - 1, eligible: false},
        {sourceBytes: 1024 ** 3 + 0.5, eligible: false},
        {sourceBytes: String(1024 ** 3), eligible: false},
        {sourceBytes: 1024 ** 3, eligible: true},
        {sourceBytes: 1024 ** 3 + 1, eligible: true},
    ])('uses only valid large source hints for small block probes ($sourceBytes)', async ({sourceBytes, eligible}) => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        store.setCompressionExperiments({rawTermBankSourceBytes: /** @type {number} */ (sourceBytes)});
        const append = vi.spyOn(store, 'tryAppend').mockResolvedValue(null);
        await store.beginImportSession().append('A', [new Uint8Array(1024)], null);
        expect(append).toHaveBeenCalledWith(expect.any(Array), null, false, eligible);
    });

    test('snapshots the probe policy in a session and resets it for later imports', async () => {
        const database = new DictionaryDatabase();
        const store = Reflect.get(database, '_termContentBlockStore');
        database.setImportOptimizationFlags({rawTermBankSourceBytes: 1024 ** 3});
        const largeSession = store.beginImportSession();
        database.setImportOptimizationFlags();
        const smallSession = store.beginImportSession();
        const append = vi.spyOn(store, 'tryAppend').mockResolvedValue(null);
        await largeSession.append('A', [new Uint8Array(1024)], null);
        await smallSession.append('A', [new Uint8Array(1024)], null);
        expect(append.mock.calls.map((call) => call[3])).toStrictEqual([true, false]);
    });

    test('keeps the usual minimum for small sessions and direct appends', async () => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        const source = new Uint8Array(1024);
        const compressionCalls = vi.mocked(compressWrappedTermContentZstdBatch).mock.calls.length;
        await expect(store.beginImportSession().append('A', [source], null)).resolves.toBeNull();
        store.setCompressionExperiments({rawTermBankSourceBytes: 1024 ** 3});
        await expect(store.tryAppend([source], null)).resolves.toBeNull();
        await expect(store.tryAppendSpans(source, Uint32Array.of(0), Uint32Array.of(source.length), null)).resolves.toBeNull();
        expect(vi.mocked(compressWrappedTermContentZstdBatch).mock.calls).toHaveLength(compressionCalls);
    });

    test.each(['array', 'ordinary', 'shared'])('selects a small initial block only after measured savings (%s)', async (kind) => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        store.setCompressionExperiments({rawTermBankSourceBytes: 1024 ** 3, experimentalGenericSpanCompression: true});
        const session = store.beginImportSession();
        const source = new Uint8Array(kind === 'shared' ? new SharedArrayBuffer(1024) : new ArrayBuffer(1024));
        source.fill(7);
        const compression = kind === 'shared' ? compressWrappedTermContentZstdSpansBatch : compressWrappedTermContentZstdBatch;
        vi.mocked(compression).mockResolvedValueOnce({chunks: [wrapCompressedTermContentBlock(new Uint8Array(64))], envelopeMs: 0, wrapped: true});
        const appendBlocks = vi.spyOn(store, '_appendCompressedBlocks');
        const append = async () => await (kind === 'array' ?
            session.append('A', [source], null) :
            session.appendSpans('A', source, Uint32Array.of(0), Uint32Array.of(source.length), null));
        const result = await append();
        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected selected content block'); }
        expect(result.contentDictName).toBe('raw-block-v2');
        expect(result.contentLengths).toStrictEqual(Uint32Array.of(source.length));
        vi.mocked(decompressTermContentZstd).mockReturnValueOnce(Uint8Array.from(source));
        await expect(store.read(result.contentOffsets[0], result.contentLengths[0], result.contentDictName)).resolves.toStrictEqual(Uint8Array.from(source));
        // The identity-compression mock no longer saves space. Once selected,
        // the existing session policy nevertheless keeps the same codec.
        await expect(append()).resolves.not.toBeNull();
        expect(appendBlocks.mock.calls.map((call) => call[4])).toStrictEqual([false, true]);
    });

    test('does not select blocks for empty inputs or insufficient savings', async () => {
        const contentStore = new TermContentOpfsStore();
        const store = new TermContentBlockStore(contentStore);
        store.setCompressionExperiments({rawTermBankSourceBytes: 1024 ** 3});
        const session = store.beginImportSession();
        const appendBlocks = vi.spyOn(store, '_appendCompressedBlocks');
        const persist = vi.spyOn(contentStore, 'appendBatchWithDerivedChunks');
        await expect(session.append('A', [], null)).resolves.toBeNull();
        await expect(session.append('A', [new Uint8Array()], null)).resolves.toBeNull();
        await expect(session.appendSpans('A', new Uint8Array(), new Uint32Array(), new Uint32Array(), null)).resolves.toBeNull();
        await expect(session.appendSpans('A', new Uint8Array(), Uint32Array.of(0), Uint32Array.of(0), null)).resolves.toBeNull();
        await expect(session.append('A', [new Uint8Array(1024)], null)).resolves.toBeNull();
        await expect(session.append('A', [new Uint8Array(1024)], null)).resolves.toBeNull();
        expect(appendBlocks.mock.calls.map((call) => call[4])).toStrictEqual([false]);
        expect(persist).not.toHaveBeenCalled();
    });

    test('bounds the extra probe per dictionary while preserving ordinary large probes', async () => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        store.setCompressionExperiments({rawTermBankSourceBytes: 1024 ** 3});
        const session = store.beginImportSession();
        const appendBlocks = vi.spyOn(store, '_appendCompressedBlocks');
        await expect(session.append('A', [new Uint8Array(1024)], null)).resolves.toBeNull();
        await expect(session.append('A', [new Uint8Array(1024)], null)).resolves.toBeNull();
        await expect(session.append('B', [new Uint8Array(1024)], null)).resolves.toBeNull();
        await expect(session.append('A', [new Uint8Array(512 * 1024)], null)).resolves.toBeNull();
        expect(appendBlocks.mock.calls.map((call) => call[4])).toStrictEqual([false, false, false]);
        session.close();
        await expect(session.append('A', [new Uint8Array(1024)], null)).rejects.toThrow('closed');
        await expect(store.beginImportSession().append('A', [new Uint8Array(1024)], null)).resolves.toBeNull();
        expect(appendBlocks).toHaveBeenCalledTimes(4);
    });

    test('keeps the initial probe available after an early reservation is declined', async () => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        store.setCompressionExperiments({rawTermBankSourceBytes: 1024 ** 3});
        const session = store.beginImportSession();
        const source = new Uint8Array(new SharedArrayBuffer(1024));
        const offsets = Uint32Array.of(0);
        const lengths = Uint32Array.of(source.length);
        expect(session.tryBeginAppendSpans('A', source, offsets, lengths, 'jmdict')).toBeNull();
        vi.mocked(compressWrappedTermContentZstdSpansBatch).mockResolvedValueOnce({chunks: [wrapCompressedTermContentBlock(new Uint8Array(64))], envelopeMs: 0, wrapped: true});
        await expect(session.appendSpans('A', source, offsets, lengths, 'jmdict')).resolves.not.toBeNull();
    });

    test('preserves the small-input probe through shared compression fallback', async () => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        store.setCompressionExperiments({rawTermBankSourceBytes: 1024 ** 3, experimentalGenericSpanCompression: true});
        const session = store.beginImportSession();
        const source = new Uint8Array(new SharedArrayBuffer(1024));
        vi.mocked(compressWrappedTermContentZstdSpansBatch).mockRejectedValueOnce(new Error('injected shared compression failure'));
        vi.mocked(compressWrappedTermContentZstdBatch).mockResolvedValueOnce({chunks: [new Uint8Array(64)], envelopeMs: 0, wrapped: false});
        await expect(session.appendSpans('A', source, Uint32Array.of(0), Uint32Array.of(source.length), null)).resolves.not.toBeNull();
    });

    test('retains savings rejection after a failed initial compression attempt', async () => {
        const store = new TermContentBlockStore(new TermContentOpfsStore());
        store.setCompressionExperiments({rawTermBankSourceBytes: 1024 ** 3});
        const session = store.beginImportSession();
        const appendBlocks = vi.spyOn(store, '_appendCompressedBlocks');
        vi.mocked(compressWrappedTermContentZstdBatch).mockRejectedValueOnce(new Error('injected compression failure'));
        await expect(session.append('A', [new Uint8Array(1024)], null)).resolves.toBeNull();
        await expect(session.append('A', [new Uint8Array(1024)], null)).resolves.toBeNull();
        expect(appendBlocks.mock.calls.map((call) => call[4])).toStrictEqual([false]);
    });

    test('preserves an explicit import block target across partial optimization updates', () => {
        const database = new DictionaryDatabase();

        database.setImportOptimizationFlags({termContentBlockTargetBytes: 2 * 1024 * 1024});
        database.setImportOptimizationFlags({expectedTermContentImportBytes: 32 * 1024 * 1024});
        expect(database.getTermContentDiagnostics().blockStore).toMatchObject({
            blockTargetBytes: 2 * 1024 * 1024,
        });

        database.setImportOptimizationFlags({termContentBlockTargetBytes: null});
        expect(database.getTermContentDiagnostics().blockStore).toMatchObject({
            blockTargetBytes: 256 * 1024,
        });
    });
    test('finishes a reserved checksum envelope without replacing its buffer', () => {
        const output = new Uint8Array(TERM_CONTENT_BLOCK_ENVELOPE_BYTES + 4);
        output.set([1, 2, 3, 4], TERM_CONTENT_BLOCK_ENVELOPE_BYTES);
        const buffer = output.buffer;

        writeCompressedTermContentBlockEnvelope(output);

        expect(output.buffer).toBe(buffer);
        expect(output).toStrictEqual(wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3, 4])));
    });

    test('validates and reports runtime block-target changes', () => {
        const blockStore = new TermContentBlockStore(new TermContentOpfsStore());

        blockStore.setBlockTargetBytes(2 * 1024 * 1024);

        expect(blockStore.getDiagnostics()).toMatchObject({blockTargetBytes: 2 * 1024 * 1024});
        expect(() => blockStore.setBlockTargetBytes(0)).toThrow(RangeError);
        expect(() => blockStore.setBlockTargetBytes(1.5)).toThrow(RangeError);
    });

    test('rejects a safe slab base whose derived reference offset overflows', async () => {
        const reserved = Promise.resolve({derivedOffsets: [Number.MAX_SAFE_INTEGER], derivedLengths: [2]});
        const contentStore = new TermContentOpfsStore();
        /** @type {Promise<{primaryOffsets: number[], primaryLengths: number[], derivedOffsets: number[], derivedLengths: number[]}>} */
        const completion = new Promise(() => {});
        vi.spyOn(contentStore, 'beginAppendBatchWithDerivedPrefix').mockReturnValue({
            reserved,
            completion,
        });
        const blockStore = new TermContentBlockStore(contentStore);
        const begin = Reflect.get(blockStore, '_beginAppendSharedSpans').bind(blockStore);
        const source = Uint8Array.of(1, 2);
        const operation = begin(
            source,
            Uint32Array.of(0, 1),
            Uint32Array.of(1, 1),
            'jmdict',
            2,
            false,
        );

        await expect(operation.storage).rejects.toThrow('safe integer range');
    });

    test.each([
        {bases: [0, 2 ** 32 + 7, Number.MAX_SAFE_INTEGER], expected: [0, 20, 2 ** 32 + 7, 2 ** 32 + 27, Number.MAX_SAFE_INTEGER]},
        {bases: [Number.MAX_SAFE_INTEGER - 20], expected: [Number.MAX_SAFE_INTEGER - 20, Number.MAX_SAFE_INTEGER]},
    ])('maps reserved reference slabs without narrowing or crossing their boundaries ($bases)', async ({bases, expected}) => {
        const count = expected.length;
        const derivedLengths = bases.map((_, index) => Math.min(2, count - index * 2) * 20);
        const reserved = {derivedOffsets: bases, derivedLengths};
        const contentStore = new TermContentOpfsStore();
        vi.spyOn(contentStore, 'beginAppendBatchWithDerivedPrefix').mockReturnValue({
            reserved: Promise.resolve(reserved),
            completion: Promise.resolve({...reserved, primaryOffsets: [0], primaryLengths: [count + 12]}),
        });
        const blockStore = new TermContentBlockStore(contentStore, {referencePackTargetBytes: 40});
        const begin = Reflect.get(blockStore, '_beginAppendSharedSpans').bind(blockStore);
        const operation = /** @type {TermContentBlockAppendOperation} */ (begin(
            new Uint8Array(count),
            Uint32Array.from({length: count}, (_, index) => index),
            new Uint32Array(count).fill(1),
            'jmdict',
            count,
            false,
        ));
        const storage = await operation.storage;
        await operation.completion;
        expect(storage.contentOffsets).toStrictEqual(new Float64Array(expected));
    });

    test.each([-1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects an invalid later reserved slab base (%s)', async (base) => {
        const reserved = {derivedOffsets: [0, base], derivedLengths: [40, 20]};
        const contentStore = new TermContentOpfsStore();
        vi.spyOn(contentStore, 'beginAppendBatchWithDerivedPrefix').mockReturnValue({
            reserved: Promise.resolve(reserved),
            completion: Promise.resolve({...reserved, primaryOffsets: [0], primaryLengths: [15]}),
        });
        const blockStore = new TermContentBlockStore(contentStore, {referencePackTargetBytes: 40});
        const begin = Reflect.get(blockStore, '_beginAppendSharedSpans').bind(blockStore);
        const operation = /** @type {TermContentBlockAppendOperation} */ (begin(
            Uint8Array.of(1, 2, 3),
            Uint32Array.of(0, 1, 2),
            Uint32Array.of(1, 1, 1),
            'jmdict',
            3,
            false,
        ));
        await expect(operation.storage).rejects.toThrow('slab offset');
        await expect(operation.completion).rejects.toThrow('slab offset');
    });

    test.each([
        [0, 2 ** 32 + 7],
        [Number.MAX_SAFE_INTEGER - 17, Number.MAX_SAFE_INTEGER - 33],
    ])('writes scalar-identical reference prefixes across block and slab boundaries (%s, %s)', async (firstBlockOffset, secondBlockOffset) => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 5,
            referencePackTargetBytes: 60,
            minInputBytes: 0,
        });
        const blockOffsets = [firstBlockOffset, secondBlockOffset];
        vi.spyOn(contentStore, 'appendBatchWithDerivedChunks').mockImplementation(async (chunks, createDerived) => {
            const blockLengths = chunks.map((chunk) => chunk.length);
            const slabs = createDerived(blockOffsets, blockLengths);
            const expected = [
                encodeRawTermContentCompactBlockReference(blockOffsets[0], blockLengths[0], 5, 0),
                encodeRawTermContentCompactBlockReference(blockOffsets[0], blockLengths[0], 5, 3),
                encodeRawTermContentCompactBlockReference(blockOffsets[1], blockLengths[1], 5, 0),
                encodeRawTermContentCompactBlockReference(blockOffsets[1], blockLengths[1], 5, 4),
            ];
            expect(slabs.map((slab) => [...slab])).toStrictEqual([
                [...expected[0], ...expected[1], ...expected[2]],
                [...expected[3]],
            ]);
            return {primaryOffsets: blockOffsets, primaryLengths: blockLengths, derivedOffsets: [100, 200], derivedLengths: [60, 20]};
        });
        await expect(blockStore.tryAppend([
            Uint8Array.of(1, 2, 3),
            Uint8Array.of(4, 5),
            Uint8Array.of(6, 7, 8, 9),
            Uint8Array.of(10),
        ], null, true)).resolves.not.toBeNull();
    });

    test.each([1, 3])('rejects an inconsistent final entry length in a cached block (%s)', async (entryLength) => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore);
        const append = vi.spyOn(contentStore, '_appendBatchInternal');
        await expect(blockStore._tryAppendPacked(() => ({
            packedChunks: [Uint8Array.of(1, 2, 3, 4, 5)],
            blockStartIndexes: Uint32Array.of(0, 2),
        }), Uint32Array.of(3, entryLength), null, true)).rejects.toThrow(RangeError);
        expect(append).not.toHaveBeenCalled();
    });

    test.each([
        {name: 'empty', starts: []},
        {name: 'missing first end', starts: [0]},
        {name: 'nonzero first start', starts: [1, 2, 4]},
        {name: 'repeated first start', starts: [0, 0, 4]},
        {name: 'missing later end', starts: [0, 2]},
        {name: 'backward later end', starts: [0, 2, 1]},
        {name: 'repeated later end', starts: [0, 2, 2]},
        {name: 'out-of-bounds later end', starts: [0, 2, 5]},
    ])('rejects $name block boundaries before appending content', async ({starts}) => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {referencePackTargetBytes: 20});
        const append = vi.spyOn(contentStore, '_appendBatchInternal');
        await expect(blockStore._tryAppendPacked(() => ({
            packedChunks: [Uint8Array.of(1, 2), Uint8Array.of(3, 4)],
            blockStartIndexes: Uint32Array.from(starts),
        }), Uint32Array.of(1, 1, 1, 1), null, true)).rejects.toThrow(new RangeError('Invalid compact term-content block reference'));
        expect(append).not.toHaveBeenCalled();
    });

    test.each([-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER - 2])('rejects an invalid later block prefix (%s)', async (laterOffset) => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {blockTargetBytes: 1, minInputBytes: 0});
        vi.spyOn(contentStore, 'appendBatchWithDerivedChunks').mockImplementation(async (chunks, createDerived) => {
            createDerived([0, laterOffset], chunks.map((chunk) => chunk.length));
            throw new Error('Invalid block fields were accepted');
        });
        await expect(blockStore.tryAppend([Uint8Array.of(1), Uint8Array.of(2)], null, true)).rejects.toThrow(RangeError);
    });

    test('atomically appends blocks and reads each logical entry', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 5,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const content = [
            new Uint8Array([1, 2, 3]),
            new Uint8Array([4, 5]),
            new Uint8Array([6, 7, 8, 9]),
        ];

        const result = await blockStore.tryAppend(content, null, true);

        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        expect(result.contentOffsets).toStrictEqual(new Float64Array([33, 53, 73]));
        expect(result.contentLengths).toBeInstanceOf(Uint32Array);
        expect(result.contentDictName).toBe('raw-block-v2');
        // Two 12-byte integrity envelopes plus nine payload bytes and three references.
        expect(Reflect.get(contentStore, '_length')).toBe(93);
        for (let i = 0; i < content.length; ++i) {
            expect(await blockStore.read(
                result.contentOffsets[i],
                result.contentLengths[i],
                result.contentDictName,
            )).toStrictEqual(content[i]);
        }
        expect(blockStore.getDiagnostics()).toMatchObject({cacheEntries: 2, cacheBytes: 9});
    });

    test('packs adjacent, empty, and out-of-order spans with the original block layout', async () => {
        const compress = vi.mocked(compressWrappedTermContentZstdBatch);
        compress.mockClear();
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 5,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array([255, 99, 1, 2, 3, 88, 4, 5, 77, 6, 7, 8, 9, 255]).subarray(1, 13);
        const offsets = new Uint32Array([1, 4, 4, 12, 2, 6, 8, 5]);
        const lengths = new Uint32Array([3, 0, 1, 0, 1, 1, 4, 2]);

        const result = await blockStore.tryAppendSpans(source, offsets, lengths, null, true);

        if (result === null) { throw new Error('Expected appended content'); }
        expect(compress).toHaveBeenCalledOnce();
        expect(compress.mock.calls[0][0]).toStrictEqual([
            new Uint8Array([1, 2, 3, 88, 2]),
            new Uint8Array([5, 6, 7, 8, 9]),
            new Uint8Array([4, 5]),
        ]);
        expect(result.contentLengths).toStrictEqual(lengths);
        for (let i = 0; i < lengths.length; ++i) {
            const expected = lengths[i] === 0 ? null : source.slice(offsets[i], offsets[i] + lengths[i]);
            expect(await blockStore.read(
                result.contentOffsets[i],
                result.contentLengths[i],
                result.contentDictName,
            )).toStrictEqual(expected);
        }
    });

    test('keeps empty-only appends out of the compressed block store', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0});
        const append = vi.spyOn(contentStore, 'appendBatchWithDerivedChunks');
        const source = new Uint8Array(new SharedArrayBuffer(1));
        const offsets = Uint32Array.of(0, 1);
        const lengths = Uint32Array.of(0, 0);
        expect(await blockStore.tryAppend([new Uint8Array(0)], 'jmdict', true)).toBeNull();
        expect(await blockStore.tryAppendSpans(source, offsets, lengths, 'jmdict', true)).toBeNull();
        expect(blockStore.tryBeginAppendSpans(source, offsets, lengths, 'jmdict', true)).toBeNull();
        expect(append).not.toHaveBeenCalled();
    });

    test.each([1, 2, 3, 255, 257, 2048])('preserves scalar references across %i-entry slabs and long block runs', async (entriesPerSlab) => {
        const compress = vi.mocked(compressWrappedTermContentZstdSpansBatch);
        compress.mockClear();
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 511,
            referencePackTargetBytes: entriesPerSlab * 20 + 7,
            minInputBytes: 0,
        });
        const lengths = Uint32Array.from({length: 1031}, (_, index) => (
            index % 17 === 0 || index === 1030 ? 0 : (index === 517 ? 800 : 3)
        ));
        const offsets = new Uint32Array(lengths.length);
        let sourceBytes = 0;
        for (let i = 0; i < lengths.length; ++i) {
            offsets[i] = sourceBytes;
            sourceBytes += lengths[i];
        }
        const source = new Uint8Array(new SharedArrayBuffer(sourceBytes));
        source.fill(7);
        /** @type {number[]} */
        let blockOffsets = [];
        /** @type {number[]} */
        let storedLengths = [];
        /** @type {Uint8Array[]} */
        let references = [];
        vi.spyOn(contentStore, 'appendBatchWithDerivedChunks').mockImplementation(async (primary, createDerived) => {
            let position = 2 ** 32 + 37;
            storedLengths = primary.map(({byteLength}) => byteLength);
            blockOffsets = primary.map(({byteLength}) => {
                const offset = position;
                position += byteLength;
                return offset;
            });
            references = await createDerived(blockOffsets, storedLengths);
            const derivedOffsets = references.map(({byteLength}) => {
                const offset = position;
                position += byteLength;
                return offset;
            });
            return {
                primaryOffsets: blockOffsets,
                primaryLengths: storedLengths,
                derivedOffsets,
                derivedLengths: references.map(({byteLength}) => byteLength),
            };
        });

        const result = await blockStore.tryAppendSpans(source, offsets, lengths, 'jmdict', true);

        if (result === null) { throw new Error('Expected compressed content'); }
        expect(compress).toHaveBeenCalledOnce();
        // Compression descriptors may coalesce; the scalar row oracle uses
        // the independently specified block boundaries of this fixture.
        const blockStarts = Uint32Array.of(0, 181, 362, 517, 518, 699, 879, 1031);
        const [, compressionOffsets, compressionLengths, compressionBlockStarts, blockLengths] = compress.mock.calls[0];
        expect(blockLengths).toStrictEqual(Uint32Array.of(510, 510, 438, 800, 510, 510, 426));
        expect(compressionOffsets).toStrictEqual(Uint32Array.from(
            blockStarts.subarray(0, -1),
            (startIndex) => offsets[startIndex],
        ));
        expect(compressionLengths).toStrictEqual(blockLengths);
        expect(compressionBlockStarts).toStrictEqual(Uint32Array.from(
            {length: blockLengths.length + 1},
            (_, index) => index,
        ));
        expect(compressionOffsets.length).toBe(7);
        expect(compressionOffsets.length).toBeLessThan(lengths.length);
        const actual = new Uint8Array(lengths.length * 20);
        let outputOffset = 0;
        for (const bytes of references) {
            expect(bytes.byteLength).toBeLessThanOrEqual(entriesPerSlab * 20);
            actual.set(bytes, outputOffset);
            outputOffset += bytes.byteLength;
        }
        expect(outputOffset).toBe(actual.byteLength);
        for (let blockIndex = 0; blockIndex < blockLengths.length; ++blockIndex) {
            let entryOffset = 0;
            for (let index = blockStarts[blockIndex]; index < blockStarts[blockIndex + 1]; ++index) {
                expect(actual.subarray(index * 20, (index + 1) * 20)).toStrictEqual(
                    encodeRawTermContentCompactBlockReference(
                        blockOffsets[blockIndex],
                        storedLengths[blockIndex],
                        blockLengths[blockIndex],
                        entryOffset === blockLengths[blockIndex] ? 0 : entryOffset,
                    ),
                );
                entryOffset += lengths[index];
            }
            expect(entryOffset).toBe(blockLengths[blockIndex]);
        }
        expect(result.contentLengths).toStrictEqual(lengths);
    });

    test('compresses shared parser spans without a main-thread packing copy', async () => {
        vi.mocked(compressWrappedTermContentZstdSpansBatch).mockClear();
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 5,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array(new SharedArrayBuffer(12));
        source.set([99, 1, 2, 3, 88, 4, 5, 77, 6, 7, 8, 9]);
        const offsets = new Uint32Array([1, 5, 12, 4, 6, 7, 3]);
        const lengths = new Uint32Array([3, 2, 0, 6, 0, 2, 1]);

        const result = await blockStore.tryAppendSpans(source, offsets, lengths, 'jmdict', true);

        const compress = vi.mocked(compressWrappedTermContentZstdSpansBatch);
        expect(compress).toHaveBeenCalledOnce();
        expect(compress.mock.calls[0][3]).toStrictEqual(Uint32Array.of(0, 3, 5, 7));
        expect(compress.mock.calls[0][4]).toStrictEqual(Uint32Array.of(5, 6, 3));
        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        for (let i = 0; i < lengths.length; ++i) {
            expect(await blockStore.read(
                result.contentOffsets[i],
                result.contentLengths[i],
                result.contentDictName,
            )).toStrictEqual(lengths[i] === 0 ? null : source.slice(offsets[i], offsets[i] + lengths[i]));
        }
    });

    test('reserves the first sufficiently compressible shared slab', async () => {
        const blockStore = new TermContentBlockStore(new TermContentOpfsStore(), {
            blockTargetBytes: 512,
            referencePackTargetBytes: 56,
            minInputBytes: 512,
        });
        const source = new Uint8Array(new SharedArrayBuffer(1024));
        source.fill(7);
        const offsets = new Uint32Array([0, 256, 512, 768]);
        const lengths = new Uint32Array([256, 256, 256, 256]);

        const operation = blockStore.tryBeginAppendSpans(source, offsets, lengths, 'jmdict');
        if (operation === null) { throw new Error('Expected source-driven early block selection'); }
        const storage = await operation.storage;
        const completion = await operation.completion;

        expect(storage.contentOffsets).toStrictEqual(new Float64Array([0, 20, 40, 60]));
        // The identity compression mock intentionally misses the real Zstd
        // savings target, which must remain observable rather than silent.
        expect(completion.initialSelectionSavingsMiss).toBe(true);
        expect(await blockStore.read(
            storage.contentOffsets[2],
            storage.contentLengths[2],
            storage.contentDictName,
        )).toStrictEqual(source.slice(512, 768));
    });

    test('does not reserve an incompressible first slab or sample unused capacity', () => {
        vi.mocked(compressWrappedTermContentZstdSpansBatch).mockClear();
        const blockStore = new TermContentBlockStore(new TermContentOpfsStore(), {
            minInputBytes: 512,
        });
        const source = new Uint8Array(new SharedArrayBuffer(8192));
        for (let i = 4096; i < source.length; ++i) {
            source[i] = i & 0xff;
        }

        expect(blockStore.tryBeginAppendSpans(
            source,
            new Uint32Array([4096]),
            new Uint32Array([4096]),
            'jmdict',
        )).toBeNull();
        expect(compressWrappedTermContentZstdSpansBatch).not.toHaveBeenCalled();
    });

    test('does not reserve a first slab below the measured-savings input floor', () => {
        const blockStore = new TermContentBlockStore(new TermContentOpfsStore(), {
            minInputBytes: 1024,
        });
        const source = new Uint8Array(new SharedArrayBuffer(512));

        expect(blockStore.tryBeginAppendSpans(
            source,
            new Uint32Array([0]),
            new Uint32Array([512]),
            'jmdict',
        )).toBeNull();
    });

    test('publishes reserved references while shared compression is pending', async () => {
        /** @type {() => void} */
        let releaseCompression = () => {};
        vi.mocked(beginCompressWrappedTermContentZstdSpansBatch).mockImplementationOnce(
            (source, offsets, lengths, blockStarts, blockLengths) => {
                /** @type {(value: {chunks: Uint8Array[], envelopeMs: number, wrapped: true}) => void} */
                let resolveCompletion = () => {};
                const completion = new Promise((resolve) => {
                    resolveCompletion = resolve;
                });
                releaseCompression = () => {
                    resolveCompletion({
                        chunks: Array.from(blockLengths, (blockLength, blockIndex) => {
                            const output = new Uint8Array(blockLength);
                            let outputOffset = 0;
                            for (let i = blockStarts[blockIndex]; i < blockStarts[blockIndex + 1]; ++i) {
                                output.set(source.subarray(offsets[i], offsets[i] + lengths[i]), outputOffset);
                                outputOffset += lengths[i];
                            }
                            return wrapCompressedTermContentBlock(output);
                        }),
                        envelopeMs: 0,
                        wrapped: true,
                    });
                };
                return {sourceConsumed: Promise.resolve(), completion};
            },
        );
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 5,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array(new SharedArrayBuffer(12));
        source.set([99, 1, 2, 3, 88, 4, 5, 77, 6, 7, 8, 9]);
        const offsets = new Uint32Array([1, 5, 8]);
        const lengths = new Uint32Array([3, 2, 4]);

        const operation = blockStore.tryBeginAppendSpans(source, offsets, lengths, 'jmdict', true);
        if (operation === null) { throw new Error('Expected an early block append operation'); }
        const storage = await operation.storage;
        expect(storage.contentOffsets).toStrictEqual(new Float64Array([0, 20, 40]));
        expect(Reflect.get(contentStore, '_length')).toBe(0);

        let competingAppendFinished = false;
        const competingAppend = contentStore.appendBatch([new Uint8Array([10])]).then((result) => {
            competingAppendFinished = true;
            return result;
        });
        await Promise.resolve();
        expect(competingAppendFinished).toBe(false);

        releaseCompression();
        await expect(operation.completion).resolves.toMatchObject({
            contentOffsets: new Float64Array([0, 20, 40]),
            contentDictName: 'raw-block-v2:jmdict',
        });
        await expect(competingAppend).resolves.toStrictEqual([{offset: 93, length: 1}]);
        for (let i = 0; i < lengths.length; ++i) {
            expect(await blockStore.read(
                storage.contentOffsets[i],
                storage.contentLengths[i],
                storage.contentDictName,
            )).toStrictEqual(source.slice(offsets[i], offsets[i] + lengths[i]));
        }
    });

    test.each([
        {compressionFails: false, setupFails: false},
        {compressionFails: true, setupFails: false},
        {compressionFails: false, setupFails: true},
        {compressionFails: true, setupFails: true},
    ])('drains borrowed compression before reservation failure completes ($compressionFails, setup: $setupFails)', async ({compressionFails, setupFails}) => {
        /** @type {() => void} */
        let consumeSource = () => {};
        /** @type {() => void} */
        let finishCompression = () => {};
        vi.mocked(beginCompressWrappedTermContentZstdSpansBatch).mockImplementationOnce(() => {
            /** @type {Promise<void>} */
            const sourceConsumed = new Promise((resolve) => { consumeSource = resolve; });
            /** @type {ReturnType<typeof beginCompressWrappedTermContentZstdSpansBatch>['completion']} */
            const completion = new Promise((resolve, reject) => {
                finishCompression = () => {
                    if (compressionFails) {
                        reject(new Error('injected later compression failure'));
                        return;
                    }
                    resolve({chunks: [wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3]))], envelopeMs: 0, wrapped: true});
                };
            });
            return {sourceConsumed, completion};
        });
        const contentStore = new TermContentOpfsStore();
        const writeError = new Error('injected earlier OPFS write failure');
        if (setupFails) {
            vi.spyOn(contentStore, 'beginAppendBatchWithDerivedPrefix').mockImplementationOnce(() => { throw writeError; });
        } else {
            Reflect.set(contentStore, '_queuedWriteError', writeError);
        }
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 3,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array(new SharedArrayBuffer(3));
        source.set([1, 2, 3]);
        const operation = blockStore.tryBeginAppendSpans(source, new Uint32Array([0]), new Uint32Array([3]), 'jmdict', true);
        if (operation === null) { throw new Error('Expected an early block append operation'); }
        let terminal = false;
        const observedCompletion = operation.completion.finally(() => { terminal = true; });
        void observedCompletion.catch(() => {});
        try {
            await expect(operation.storage).rejects.toBe(writeError);
            await new Promise((resolve) => { setTimeout(resolve, 0); });
            expect(terminal).toBe(false);
            consumeSource();
            await operation.sourceConsumed;
            await Promise.resolve();
            expect(terminal).toBe(false);
        } finally {
            consumeSource();
            finishCompression();
            await expect(observedCompletion).rejects.toBe(writeError);
        }
        expect(terminal).toBe(true);
        Reflect.set(contentStore, '_queuedWriteError', null);
        const retry = blockStore.tryBeginAppendSpans(source, new Uint32Array([0]), new Uint32Array([3]), 'jmdict', true);
        if (retry === null) { throw new Error('Expected a healthy retry'); }
        const stored = await retry.completion;
        expect(await blockStore.read(stored.contentOffsets[0], stored.contentLengths[0], stored.contentDictName)).toStrictEqual(source);
    });

    test.each([false, true])('retains the database borrowed-source lease until failed reservation compression drains (setup: %s)', async (setupFails) => {
        /** @type {() => void} */
        let consumeSource = () => {};
        /** @type {() => void} */
        let finishCompression = () => {};
        const compress = vi.mocked(beginCompressWrappedTermContentZstdSpansBatch).mockImplementationOnce(() => {
            /** @type {Promise<void>} */
            const sourceConsumed = new Promise((resolve) => { consumeSource = resolve; });
            /** @type {ReturnType<typeof beginCompressWrappedTermContentZstdSpansBatch>['completion']} */
            const completion = new Promise((resolve) => {
                finishCompression = () => {
                    resolve({chunks: [wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3]))], envelopeMs: 0, wrapped: true});
                };
            });
            return {sourceConsumed, completion};
        });
        compress.mockClear();
        const database = new DictionaryDatabase();
        Reflect.set(database, '_bulkImportTransactionOpen', true);
        Reflect.set(database, '_deferTermsVirtualTableSync', true);
        Reflect.set(database, '_termContentZstdInitialized', true);
        const contentStore = new TermContentOpfsStore();
        const writeError = new Error('injected retained write failure');
        if (setupFails) {
            vi.spyOn(contentStore, 'beginAppendBatchWithDerivedPrefix').mockImplementationOnce(() => { throw writeError; });
        } else {
            Reflect.set(contentStore, '_queuedWriteError', writeError);
        }
        const blockStore = new TermContentBlockStore(contentStore, {blockTargetBytes: 3, minInputBytes: 0});
        Reflect.set(database, '_termContentBlockImportSession', {
            /**
             * @param {string} _dictionary
             * @param {Uint8Array} source
             * @param {Uint32Array} offsets
             * @param {Uint32Array} lengths
             * @returns {ReturnType<TermContentBlockStore['tryBeginAppendSpans']>}
             */
            tryBeginAppendSpans(_dictionary, source, offsets, lengths) {
                return blockStore.tryBeginAppendSpans(source, offsets, lengths, 'jmdict', true);
            },
        });
        const appendRecords = vi.fn();
        Reflect.set(database, '_termRecordStore', {prepareArtifactChunkLookupIndexes: () => null, appendBatch: appendRecords});
        const releaseBorrowedContent = vi.fn();
        const source = new Uint8Array(new SharedArrayBuffer(3));
        source.set([1, 2, 3]);
        /** @type {Parameters<DictionaryDatabase['_bulkAddArtifactTermsChunkWithContentDedup']>[0]} */
        const chunk = {
            dictionary: 'JMdict',
            rowCount: 1,
            expressionBytesList: [new TextEncoder().encode('test')],
            readingBytesList: [new Uint8Array(0)],
            readingEqualsExpressionList: new Uint8Array([1]),
            scoreList: new Int32Array(1),
            sequenceList: new Int32Array([-1]),
            contentBytesList: [],
            contentHash1List: new Uint32Array(0),
            contentHash2List: new Uint32Array(0),
            contentBytesBuffer: source,
            contentBytesBaseOffset: 0,
            contentMetaList: new Uint32Array([0, 3, 10, 20]),
            contentDictNameList: null,
            uniformContentDictName: 'raw',
            releaseBorrowedContent,
            contentUniqueIndexList: new Uint32Array([0]),
            contentDedupPlan: {
                uniqueCount: 1,
                sourceRowCount: 1,
                resolvedFlags: new Uint8Array(1),
                resolvedOffsets: new Float64Array(1),
                resolvedLengths: new Uint32Array(1),
                resolvedDictNames: null,
                pendingEpochs: new Uint32Array(1),
                pendingIndexes: new Uint32Array(1),
                nextEpoch: 1,
                nextUnresolvedUniqueIndex: 0,
                persistedLookupRequired: false,
            },
        };
        const importing = Reflect.get(database, '_bulkAddArtifactTermsChunkWithContentDedup').call(database, chunk);
        void importing.catch(() => {});
        try {
            await vi.waitFor(() => expect(compress).toHaveBeenCalledOnce());
            await new Promise((resolve) => { setTimeout(resolve, 0); });
            expect(releaseBorrowedContent).not.toHaveBeenCalled();
            expect(appendRecords).not.toHaveBeenCalled();
            consumeSource();
            await Promise.resolve();
            expect(releaseBorrowedContent).not.toHaveBeenCalled();
        } finally {
            consumeSource();
            finishCompression();
            await expect(importing).rejects.toBe(writeError);
        }
        expect(releaseBorrowedContent).toHaveBeenCalledOnce();
        expect(Reflect.get(database, '_termEntryContentMetaHashPairPendingCount')).toBe(0);
    });

    test('uses the reserved block plan after parallel shared compression fails', async () => {
        vi.mocked(beginCompressWrappedTermContentZstdSpansBatch).mockImplementationOnce(() => {
            const error = new Error('injected reservation compression failure');
            return {sourceConsumed: Promise.reject(error), completion: Promise.reject(error)};
        });
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 3,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array(new SharedArrayBuffer(6));
        source.set([1, 2, 3, 4, 5, 6]);

        const operation = blockStore.tryBeginAppendSpans(
            source,
            new Uint32Array([0, 3]),
            new Uint32Array([3, 3]),
            'jmdict',
            true,
        );
        if (operation === null) { throw new Error('Expected an early block append operation'); }
        const storage = await operation.storage;
        await expect(operation.completion).resolves.toMatchObject({
            contentOffsets: new Float64Array([0, 20]),
        });
        expect(await blockStore.read(
            storage.contentOffsets[1],
            storage.contentLengths[1],
            storage.contentDictName,
        )).toStrictEqual(new Uint8Array([4, 5, 6]));
    });

    test('does not reread shared source after compression acknowledged consumption', async () => {
        vi.mocked(beginCompressWrappedTermContentZstdSpansBatch).mockImplementationOnce(() => {
            const error = new Error('injected failure after source consumption');
            return {sourceConsumed: Promise.resolve(), completion: Promise.reject(error)};
        });
        const blockStore = new TermContentBlockStore(new TermContentOpfsStore(), {
            blockTargetBytes: 3,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array(new SharedArrayBuffer(6));
        source.set([1, 2, 3, 4, 5, 6]);

        const operation = blockStore.tryBeginAppendSpans(
            source,
            new Uint32Array([0, 3]),
            new Uint32Array([3, 3]),
            'jmdict',
            true,
        );
        if (operation === null) { throw new Error('Expected an early block append operation'); }

        await expect(operation.sourceConsumed).resolves.toBeUndefined();
        await expect(operation.completion).rejects.toThrow('failure after source consumption');
    });

    test('falls back to packed compression when shared-span dispatch fails', async () => {
        vi.mocked(compressWrappedTermContentZstdSpansBatch).mockRejectedValueOnce(new Error('injected span failure'));
        const blockStore = new TermContentBlockStore(new TermContentOpfsStore(), {
            blockTargetBytes: 5,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array(new SharedArrayBuffer(5));
        source.set([1, 2, 3, 4, 5]);

        const result = await blockStore.tryAppendSpans(
            source,
            new Uint32Array([0, 3]),
            new Uint32Array([3, 2]),
            'jmdict',
            true,
        );

        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        expect(await blockStore.read(
            result.contentOffsets[1],
            result.contentLengths[1],
            result.contentDictName,
        )).toStrictEqual(new Uint8Array([4, 5]));
    });

    test('rejects invalid shared-slab spans before writing', async () => {
        const blockStore = new TermContentBlockStore(new TermContentOpfsStore(), {minInputBytes: 0});

        await expect(blockStore.tryAppendSpans(
            new Uint8Array([1, 2, 3]),
            new Uint32Array([2]),
            new Uint32Array([2]),
            null,
            true,
        )).rejects.toThrow('out of bounds');
    });

    test('repacks shared-slab input after parallel compression detaches output', async () => {
        vi.mocked(compressWrappedTermContentZstdBatch).mockImplementationOnce(async (chunks) => {
            for (const chunk of chunks) {
                structuredClone(chunk, {transfer: [chunk.buffer]});
            }
            throw new Error('injected worker failure');
        });
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 3,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array([1, 2, 3, 4, 5, 6]);

        const result = await blockStore.tryAppendSpans(
            source,
            new Uint32Array([0, 3]),
            new Uint32Array([3, 3]),
            null,
            true,
        );

        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        expect(await blockStore.read(
            result.contentOffsets[0],
            result.contentLengths[0],
            result.contentDictName,
        )).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(await blockStore.read(
            result.contentOffsets[1],
            result.contentLengths[1],
            result.contentDictName,
        )).toStrictEqual(new Uint8Array([4, 5, 6]));
    });

    test('checksums compressed slabs after parallel compression detaches its input', async () => {
        vi.mocked(compressWrappedTermContentZstdBatch).mockImplementationOnce(async (chunks) => {
            const compressed = chunks.map((chunk) => Uint8Array.from(chunk));
            for (const chunk of chunks) {
                structuredClone(chunk, {transfer: [chunk.buffer]});
            }
            return {chunks: compressed, envelopeMs: 0, wrapped: false};
        });
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 3,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array([1, 2, 3, 4, 5, 6]);

        const result = await blockStore.tryAppendSpans(
            source,
            new Uint32Array([0, 3]),
            new Uint32Array([3, 3]),
            null,
            true,
        );

        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        expect(await blockStore.read(
            result.contentOffsets[0],
            result.contentLengths[0],
            result.contentDictName,
        )).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(await blockStore.read(
            result.contentOffsets[1],
            result.contentLengths[1],
            result.contentDictName,
        )).toStrictEqual(new Uint8Array([4, 5, 6]));
    });

    test('stores worker-wrapped slabs without adding a second envelope', async () => {
        vi.mocked(compressWrappedTermContentZstdBatch).mockImplementationOnce(async (chunks) => ({
            chunks: chunks.map((chunk) => wrapCompressedTermContentBlock(chunk)),
            envelopeMs: 0.25,
            wrapped: true,
        }));
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 6,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const content = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])];

        const result = await blockStore.tryAppend(content, null, true);

        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        expect(/** @type {TermContentBlockAppendResult} */ (result).envelopeMs).toBe(0.25);
        // One six-byte block, one 12-byte envelope, and two 20-byte references.
        expect(Reflect.get(contentStore, '_length')).toBe(58);
        expect(await blockStore.read(
            result.contentOffsets[0],
            result.contentLengths[0],
            result.contentDictName,
        )).toStrictEqual(content[0]);
        expect(await blockStore.read(
            result.contentOffsets[1],
            result.contentLengths[1],
            result.contentDictName,
        )).toStrictEqual(content[1]);
    });

    test('falls back when batch compression returns an incomplete result', async () => {
        vi.mocked(compressWrappedTermContentZstdBatch).mockResolvedValueOnce({chunks: [], envelopeMs: 0, wrapped: true});
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 3,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const source = new Uint8Array([1, 2, 3, 4, 5, 6]);

        const result = await blockStore.tryAppendSpans(
            source,
            new Uint32Array([0, 3]),
            new Uint32Array([3, 3]),
            null,
            true,
        );

        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        expect(await blockStore.read(
            result.contentOffsets[0],
            result.contentLengths[0],
            result.contentDictName,
        )).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(await blockStore.read(
            result.contentOffsets[1],
            result.contentLengths[1],
            result.contentDictName,
        )).toStrictEqual(new Uint8Array([4, 5, 6]));
    });

    test('repacks detached slabs and falls back after parallel compression fails', async () => {
        vi.mocked(compressWrappedTermContentZstdBatch).mockImplementationOnce(async (chunks) => {
            for (const chunk of chunks) {
                structuredClone(chunk, {transfer: [chunk.buffer]});
            }
            throw new Error('injected worker failure');
        });
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 3,
            referencePackTargetBytes: 56,
            minInputBytes: 0,
        });
        const content = [
            new Uint8Array([1, 2, 3]),
            new Uint8Array([4, 5, 6]),
        ];

        const result = await blockStore.tryAppend(content, null, true);

        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        expect(await blockStore.read(
            result.contentOffsets[0],
            result.contentLengths[0],
            result.contentDictName,
        )).toStrictEqual(content[0]);
        expect(await blockStore.read(
            result.contentOffsets[1],
            result.contentLengths[1],
            result.contentDictName,
        )).toStrictEqual(content[1]);
    });

    test('does not publish a corruption verdict from an invalidated content generation', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore);
        /** @type {PromiseWithResolvers<Uint8Array|null>} */
        const deferred = Promise.withResolvers();
        vi.spyOn(contentStore, 'readSlice').mockReturnValueOnce(deferred.promise);
        const pending = blockStore.readDetailed(0, 1, 'raw');
        blockStore.clearCache();
        deferred.reject(new TermContentIntegrityError('old content snapshot shrank'));
        await expect(pending).resolves.toEqual({status: 'temporarilyUnavailable', reason: 'Term content changed during read'});
    });

    test('coalesces concurrent reads of entries in the same block', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 1024,
            referencePackTargetBytes: 1024,
            minInputBytes: 0,
        });
        const result = await blockStore.tryAppend([
            new Uint8Array([1, 2, 3]),
            new Uint8Array([4, 5, 6]),
        ], null, true);
        expect(result).not.toBeNull();
        if (result === null) { throw new Error('Expected appended content'); }
        blockStore.clearCache();
        const readSlice = vi.spyOn(contentStore, 'readSlice');

        const values = await Promise.all(Array.from(result.contentOffsets, (offset, index) => blockStore.read(
            offset,
            result.contentLengths[index],
            result.contentDictName,
        )));

        expect(values).toStrictEqual([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])]);
        // Two compact-reference reads and one coalesced compressed-block read.
        expect(readSlice).toHaveBeenCalledTimes(3);
        expect(blockStore.getDiagnostics()).toMatchObject({inFlightBlocks: 0});
    });

    test('reads a verification batch from each compressed block once', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 1024,
            referencePackTargetBytes: 1024,
            minInputBytes: 0,
        });
        const content = [
            new Uint8Array([1, 2, 3]),
            new Uint8Array([4, 5, 6]),
            new Uint8Array([7, 8, 9]),
        ];
        const stored = await blockStore.tryAppend(content, null, true);
        expect(stored).not.toBeNull();
        if (stored === null) { throw new Error('Expected stored content'); }
        blockStore.clearCache();
        const readSlice = vi.spyOn(contentStore, 'readSlice');

        const results = await blockStore.readDetailedBatch(Array.from(
            stored.contentOffsets,
            (contentOffset, index) => ({
                contentOffset,
                contentLength: stored.contentLengths[index],
                contentDictName: stored.contentDictName,
            }),
        ));

        expect(results).toStrictEqual(content.map((bytes) => ({status: 'ok', bytes})));
        // Compact references are read directly from the import overlay; only
        // the grouped compressed block enters the scalar storage reader.
        expect(readSlice).toHaveBeenCalledOnce();
        expect(blockStore.getDiagnostics()).toMatchObject({inFlightBlocks: 0});
    });

    test('settles valid batch peers when another compact reference is corrupt', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 1024,
            referencePackTargetBytes: 1024,
            minInputBytes: 0,
        });
        const content = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])];
        const stored = await blockStore.tryAppend(content, null, true);
        expect(stored).not.toBeNull();
        if (stored === null) { throw new Error('Expected stored content'); }
        const [{offset: corruptOffset}] = await contentStore.appendBatch([new Uint8Array(20)]);
        blockStore.clearCache();

        const results = await blockStore.readDetailedBatch([
            {
                contentOffset: stored.contentOffsets[0],
                contentLength: stored.contentLengths[0],
                contentDictName: stored.contentDictName,
            },
            {
                contentOffset: corruptOffset,
                contentLength: 3,
                contentDictName: stored.contentDictName,
            },
            {
                contentOffset: stored.contentOffsets[1],
                contentLength: stored.contentLengths[1],
                contentDictName: stored.contentDictName,
            },
        ]);

        expect(results[0]).toStrictEqual({status: 'ok', bytes: content[0]});
        expect(results[1]).toMatchObject({status: 'corrupt', reason: expect.stringContaining('reference')});
        expect(results[2]).toStrictEqual({status: 'ok', bytes: content[1]});
        expect(blockStore.getDiagnostics()).toMatchObject({inFlightBlocks: 0});
    });

    test('classifies every entry when a grouped compressed-block load fails', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {
            blockTargetBytes: 1024,
            referencePackTargetBytes: 1024,
            minInputBytes: 0,
        });
        const stored = await blockStore.tryAppend([
            new Uint8Array([1, 2, 3]),
            new Uint8Array([4, 5, 6]),
        ], null, true);
        expect(stored).not.toBeNull();
        if (stored === null) { throw new Error('Expected stored content'); }
        blockStore.clearCache();
        const originalReadSlice = contentStore.readSlice.bind(contentStore);
        const referenceOffsets = new Set(stored.contentOffsets);
        vi.spyOn(contentStore, 'readSlice').mockImplementation(async (offset, length) => {
            if (!referenceOffsets.has(offset)) {
                throw new Error('injected block read failure');
            }
            return await originalReadSlice(offset, length);
        });

        const results = await blockStore.readDetailedBatch(Array.from(
            stored.contentOffsets,
            (contentOffset, index) => ({
                contentOffset,
                contentLength: stored.contentLengths[index],
                contentDictName: stored.contentDictName,
            }),
        ));

        expect(results).toHaveLength(2);
        expect(results.every(({status}) => status === 'temporarilyUnavailable')).toBe(true);
        expect(results.map((result) => {
            if (result.status === 'ok') { throw new Error('Expected a failed detailed read'); }
            return result.reason;
        })).toEqual([
            'injected block read failure',
            'injected block read failure',
        ]);
        expect(blockStore.getDiagnostics()).toMatchObject({inFlightBlocks: 0});
    });

    test('rejects malformed compact block metadata before block decompression', async () => {
        const contentStore = new TermContentOpfsStore();
        await contentStore.appendBatch([new Uint8Array(20)]);
        const readSlice = vi.spyOn(contentStore, 'readSlice');
        const blockStore = new TermContentBlockStore(contentStore);

        expect(await blockStore.read(0, 1, 'raw-block-v2')).toBeNull();
        await expect(blockStore.readDetailed(0, 1, 'raw-block-v2')).resolves.toMatchObject({status: 'corrupt'});
        expect(readSlice).toHaveBeenCalledTimes(2);
        expect(blockStore.getDiagnostics().lastError).toMatchObject({
            contentOffset: 0,
            contentLength: 1,
            contentDictName: 'raw-block-v2',
        });
    });

    test('classifies an unsafe legacy block address as corrupt instead of transiently unavailable', async () => {
        const contentStore = new TermContentOpfsStore();
        // Corrupt valid bytes so this exercises the reader, not encoder validation.
        const reference = encodeRawTermContentBlockReference(Number.MAX_SAFE_INTEGER - 1, 1, 2, 0, 1);
        new DataView(reference.buffer).setBigUint64(4, BigInt(Number.MAX_SAFE_INTEGER), true);
        const [{offset: referenceOffset}] = await contentStore.appendBatch([reference]);
        const blockStore = new TermContentBlockStore(contentStore);

        await expect(blockStore.readDetailed(referenceOffset, 1, 'raw-block-v1')).resolves.toMatchObject({
            status: 'corrupt',
            reason: expect.stringContaining('reference'),
        });
    });

    test('rejects corrupted compressed block bytes before decompression', async () => {
        vi.mocked(decompressTermContentZstd).mockClear();
        const contentStore = new TermContentOpfsStore();
        const block = wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3]));
        block[12] ^= 0xff;
        await contentStore.appendBatch([block]);
        const [{offset: referenceOffset}] = await contentStore.appendBatch([
            encodeRawTermContentBlockReference(0, block.byteLength, 3, 0, 3),
        ]);
        const blockStore = new TermContentBlockStore(contentStore);

        await expect(blockStore.readDetailed(referenceOffset, 3, 'raw-block-v1')).resolves.toMatchObject({
            status: 'corrupt',
            reason: expect.stringContaining('stored payload'),
        });
        expect(blockStore.getDiagnostics().lastError).toMatchObject({
            blockOffset: 0,
        });
        expect(decompressTermContentZstd).not.toHaveBeenCalled();
    });

    test('reads an online immutable replacement frame without touching retired source bytes', async () => {
        const contentStore = new TermContentOpfsStore();
        const oldBlock = wrapCompressedTermContentBlock(new Uint8Array([9, 9, 9]));
        await contentStore.appendBatch([oldBlock]);
        const [{offset: referenceOffset}] = await contentStore.appendBatch([
            encodeRawTermContentBlockReference(0, oldBlock.byteLength, 3, 0, 3),
        ]);
        const readSlice = vi.spyOn(contentStore, 'readSlice');
        const blockStore = new TermContentBlockStore(contentStore);
        const release = vi.fn();
        /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentResolvedFrame} */
        const resolvedFrame = {
            bytes: new Uint8Array([1, 2, 3]),
            codecId: 'manabitan-zstd-' + 'b'.repeat(64),
            envelope: 'none',
            decodedLength: 3,
            physicalKey: 'root-1:file-1:0:3',
            release,
        };
        const resolver = vi.fn(async () => resolvedFrame);
        blockStore.setOnlineFrameResolver(resolver);
        vi.mocked(decompressTermContentZstd).mockImplementationOnce((bytes) => {
            expect(release).not.toHaveBeenCalled();
            return Uint8Array.from(bytes);
        });

        const legacyLabel = 'raw-block-v1:' + resolvedFrame.codecId;
        await expect(blockStore.readDetailed(referenceOffset, 3, legacyLabel)).resolves.toEqual({
            status: 'ok',
            bytes: new Uint8Array([1, 2, 3]),
        });
        expect(resolver).toHaveBeenCalledWith({
            kind: 'block',
            logicalOffset: 0,
            recordLength: oldBlock.byteLength,
            sourceStoredLength: oldBlock.byteLength,
            originalCodecId: null,
            expectedDecodedLength: 3,
            originalEnvelope: 'mbc2',
        });
        expect(readSlice).toHaveBeenCalledOnce();
        expect(readSlice).toHaveBeenCalledWith(referenceOffset, RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES);
        expect(decompressTermContentZstd).toHaveBeenCalledWith(
            new Uint8Array([1, 2, 3]),
            resolvedFrame.codecId,
            {defaultHeapSize: 3, maxOutputSize: 3, codecSource: 'immutable-layout'},
        );
        expect(release).toHaveBeenCalledOnce();
    });

    test('rejects a reference whose entry extends beyond its block', async () => {
        const contentStore = new TermContentOpfsStore();
        const block = wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3]));
        await contentStore.appendBatch([block]);
        const reference = encodeRawTermContentBlockReference(0, block.byteLength, 3, 2, 1);
        new DataView(reference.buffer).setUint32(24, 2, true);
        const [{offset: referenceOffset}] = await contentStore.appendBatch([reference]);
        const blockStore = new TermContentBlockStore(contentStore);

        expect(await blockStore.read(referenceOffset, 2, 'raw-block-v1')).toBeNull();
        expect(blockStore.getDiagnostics().lastError).toMatchObject({
            contentOffset: referenceOffset,
            contentLength: 2,
            decodedEntryLength: null,
        });
    });

    test('bounds decompression by the persisted uncompressed block length', async () => {
        vi.mocked(decompressTermContentZstd).mockClear();
        const contentStore = new TermContentOpfsStore();
        const block = wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3, 4]));
        await contentStore.appendBatch([block]);
        const [{offset: referenceOffset}] = await contentStore.appendBatch([
            encodeRawTermContentBlockReference(0, block.byteLength, 3, 0, 3),
        ]);
        const blockStore = new TermContentBlockStore(contentStore);

        await expect(blockStore.readDetailed(referenceOffset, 3, 'raw-block-v1')).resolves.toMatchObject({
            status: 'corrupt',
            reason: 'Term content block decompression failed',
        });
        expect(decompressTermContentZstd).toHaveBeenCalledWith(
            new Uint8Array([1, 2, 3, 4]),
            null,
            {defaultHeapSize: 3, maxOutputSize: 3},
        );
        expect(blockStore.getDiagnostics().lastError).toMatchObject({
            blockOffset: 0,
            blockUncompressedLength: 3,
            error: expect.stringContaining('exceeds configured output limit 3'),
        });
    });

    test('does not reuse a cached block for a conflicting uncompressed length', async () => {
        const contentStore = new TermContentOpfsStore();
        const block = wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3]));
        await contentStore.appendBatch([block]);
        const references = await contentStore.appendBatch([
            encodeRawTermContentBlockReference(0, block.byteLength, 3, 0, 3),
            encodeRawTermContentBlockReference(0, block.byteLength, 4, 0, 3),
        ]);
        const blockStore = new TermContentBlockStore(contentStore);

        expect(await blockStore.read(references[0].offset, 3, 'raw-block-v1')).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(await blockStore.read(references[1].offset, 3, 'raw-block-v1')).toBeNull();
        await expect(blockStore.readDetailed(references[1].offset, 3, 'raw-block-v1')).resolves.toMatchObject({status: 'corrupt'});
        expect(blockStore.getDiagnostics().lastError).toMatchObject({
            blockOffset: 0,
            expectedLength: 4,
            actualLength: 3,
        });
    });
});


describe('compression flag storage propagation', () => {
    test('resets storage-side compression flags on the next import', () => {
        const db = new DictionaryDatabase();
        const options = {experimentalGenericSpanCompression: false};
        db.setImportOptimizationFlags(options);
        options.experimentalGenericSpanCompression = true;
        expect(db._termContentBlockStore.getDiagnostics().compressionExperiments).toMatchObject({experimentalGenericSpanCompression: false});
        db.setImportOptimizationFlags();
        expect(db._termContentBlockStore.getDiagnostics().compressionExperiments).toMatchObject({experimentalGenericSpanCompression: true});
    });
});

describe('precompressed term content blocks', () => {
    test('appends multi-batch contiguous MBC2 blocks directly and reads back entries', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore);
        const e0 = new Uint8Array([10, 20, 30, 40]);
        const e1 = new Uint8Array([50, 60]);
        const e2 = new Uint8Array([70, 80, 90]);
        const b0Raw = new Uint8Array([...e0, ...e1]);
        const b0 = wrapCompressedTermContentBlock(b0Raw);
        const b1 = wrapCompressedTermContentBlock(e2);
        const batch0 = new Uint8Array(b0.byteLength + b1.byteLength);
        batch0.set(b0, 0);
        batch0.set(b1, b0.byteLength);
        const result = await blockStore.tryAppendPrecompressedBlocks({
            compressionDictName: null,
            blockBatches: [batch0],
            blockBatchCounts: new Uint32Array([2]),
            blockCompressedLengths: new Uint32Array([b0.byteLength, b1.byteLength]),
            blockUncompressedLengths: new Uint32Array([b0Raw.byteLength, e2.byteLength]),
            blockStartIndexes: new Uint32Array([0, 2, 3]),
            uniqueLengths: new Uint32Array([e0.byteLength, e1.byteLength, e2.byteLength]),
            uncompressedBytes: b0Raw.byteLength + e2.byteLength,
            compressedBytes: batch0.byteLength,
            packMs: 1,
            compressMs: 2,
            envelopeMs: 0,
        }, true);
        expect(result).not.toBeNull();
        expect(result?.contentDictName).toBe('raw-block-v4');
        expect(await blockStore.read(/** @type {number} */ (result?.contentOffsets[0]), e0.byteLength, 'raw-block-v4')).toStrictEqual(e0);
        expect(await blockStore.read(/** @type {number} */ (result?.contentOffsets[1]), e1.byteLength, 'raw-block-v4')).toStrictEqual(e1);
        expect(await blockStore.read(/** @type {number} */ (result?.contentOffsets[2]), e2.byteLength, 'raw-block-v4')).toStrictEqual(e2);
        const batch = await blockStore.readDetailedBatch([
            {contentOffset: /** @type {number} */ (result?.contentOffsets[0]), contentLength: e0.byteLength, contentDictName: 'raw-block-v4'},
            {contentOffset: /** @type {number} */ (result?.contentOffsets[2]), contentLength: e2.byteLength, contentDictName: 'raw-block-v4'},
        ]);
        expect(batch.map((item) => (item.status === 'ok' ? item.bytes : null))).toStrictEqual([e0, e2]);
    });

    test('keeps raw-block-v4 consistent when a session falls back from precompressed blocks to span appends', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const session = blockStore.beginImportSession();
        const e0 = new TextEncoder().encode('precompressed-entry-0'.repeat(8));
        const b0 = wrapCompressedTermContentBlock(e0);
        const first = await session.appendPrecompressedBlocks('JMnedict', {
            compressionDictName: null,
            blockBatches: [b0],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([b0.byteLength]),
            blockUncompressedLengths: new Uint32Array([e0.byteLength]),
            blockStartIndexes: new Uint32Array([0, 1]),
            uniqueLengths: new Uint32Array([e0.byteLength]),
            uncompressedBytes: e0.byteLength,
            compressedBytes: b0.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
        });
        expect(first?.contentDictName).toBe('raw-block-v4');
        const e1 = new TextEncoder().encode('fallback-entry-1'.repeat(8));
        const second = await session.appendSpans(
            'JMnedict',
            e1,
            new Uint32Array([0]),
            new Uint32Array([e1.byteLength]),
            null,
        );
        expect(second?.contentDictName).toBe('raw-block-v4');
        expect(await blockStore.read(/** @type {number} */ (second?.contentOffsets[0]), e1.byteLength, 'raw-block-v4')).toStrictEqual(e1);
        session.close();
    });

    test('returns null for small unforced inputs and rejects bad magic or length sums', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore);
        const b0 = wrapCompressedTermContentBlock(new Uint8Array([1, 2, 3, 4]));
        await expect(blockStore.tryAppendPrecompressedBlocks({
            compressionDictName: null,
            blockBatches: [b0],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([b0.byteLength]),
            blockUncompressedLengths: new Uint32Array([4]),
            blockStartIndexes: new Uint32Array([0, 1]),
            uniqueLengths: new Uint32Array([4]),
            uncompressedBytes: 4,
            compressedBytes: b0.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
        }, false)).resolves.toBeNull();

        const corrupt = new Uint8Array(b0);
        corrupt[0] ^= 0xff;
        await expect(blockStore.tryAppendPrecompressedBlocks({
            compressionDictName: null,
            blockBatches: [corrupt],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([corrupt.byteLength]),
            blockUncompressedLengths: new Uint32Array([4]),
            blockStartIndexes: new Uint32Array([0, 1]),
            uniqueLengths: new Uint32Array([4]),
            uncompressedBytes: 4,
            compressedBytes: corrupt.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
        }, true)).rejects.toThrow('invalid envelope magic');

        await expect(blockStore.tryAppendPrecompressedBlocks({
            compressionDictName: null,
            blockBatches: [b0],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([b0.byteLength]),
            blockUncompressedLengths: new Uint32Array([5]),
            blockStartIndexes: new Uint32Array([0, 1]),
            uniqueLengths: new Uint32Array([4]),
            uncompressedBytes: 5,
            compressedBytes: b0.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
        }, true)).rejects.toThrow('length mismatch');
    });

    test('accepts columnar rawZstdInitialWrite blocks even when larger than uncompressed input', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: 0.5});
        const mbc5Header = new Uint8Array(24 + 8);
        mbc5Header.set([0x4d, 0x42, 0x43, 0x35], 0);
        const frame = new Uint8Array(9 + 3 + mbc5Header.byteLength);
        new DataView(frame.buffer).setUint32(0, 0xfd2fb528, true);
        frame[4] = 0xa0;
        new DataView(frame.buffer).setUint32(5, mbc5Header.byteLength, true);
        const bhdr = 1 | (mbc5Header.byteLength << 3);
        frame[9] = bhdr & 0xff;
        frame[10] = (bhdr >>> 8) & 0xff;
        frame[11] = (bhdr >>> 16) & 0xff;
        frame.set(mbc5Header, 12);
        const wrapped = wrapCompressedTermContentBlock(frame);
        expect(wrapped.byteLength).toBeGreaterThan(mbc5Header.byteLength);

        const baseDescriptor = {
            compressionDictName: null,
            blockBatches: [wrapped],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([wrapped.byteLength]),
            blockUncompressedLengths: new Uint32Array([mbc5Header.byteLength]),
            blockStartIndexes: new Uint32Array([0, 1]),
            uniqueLengths: new Uint32Array([1]),
            uncompressedBytes: mbc5Header.byteLength,
            compressedBytes: wrapped.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
            columnarBlocks: true,
        };
        await expect(blockStore.tryAppendPrecompressedBlocks(baseDescriptor, false)).resolves.toBeNull();
        const accepted = await blockStore.tryAppendPrecompressedBlocks({...baseDescriptor, rawZstdInitialWrite: true}, false);
        expect(accepted).not.toBeNull();
        expect(accepted?.contentDictName).toBe('raw-block-v5');

        const corrupt = new Uint8Array(wrapped);
        corrupt[0] ^= 0xff;
        await expect(blockStore.tryAppendPrecompressedBlocks({
            ...baseDescriptor,
            rawZstdInitialWrite: true,
            blockBatches: [corrupt],
        }, false)).rejects.toThrow('invalid envelope magic');
    });

    test('aliases distant raw-block-v4 offsets into a single 32-bit delta window and preserves raw-block-v3 reads', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const session = blockStore.beginImportSession();
        const e0 = new TextEncoder().encode('first-chunk-entry-0'.repeat(4));
        const b0 = wrapCompressedTermContentBlock(e0);
        const first = await session.appendPrecompressedBlocks('Daijisen', {
            compressionDictName: null,
            blockBatches: [b0],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([b0.byteLength]),
            blockUncompressedLengths: new Uint32Array([e0.byteLength]),
            blockStartIndexes: new Uint32Array([0, 1]),
            uniqueLengths: new Uint32Array([e0.byteLength]),
            uncompressedBytes: e0.byteLength,
            compressedBytes: b0.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
        });
        expect(first?.contentDictName).toBe('raw-block-v4');

        // Append > 64 KiB of filler so the next raw-block-v4 header slot is > 4095 slots away.
        await contentStore.appendBatch([new Uint8Array(96 * 1024)]);

        const e1 = new TextEncoder().encode('second-chunk-entry-1'.repeat(4));
        const b1 = wrapCompressedTermContentBlock(e1);
        const second = await session.appendPrecompressedBlocks('Daijisen', {
            compressionDictName: null,
            blockBatches: [b1],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([b1.byteLength]),
            blockUncompressedLengths: new Uint32Array([e1.byteLength]),
            blockStartIndexes: new Uint32Array([0, 1]),
            uniqueLengths: new Uint32Array([e1.byteLength]),
            uncompressedBytes: e1.byteLength,
            compressedBytes: b1.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
        });
        expect(second?.contentDictName).toBe('raw-block-v4');

        const mixed = new Float64Array([
            /** @type {number} */ (first?.contentOffsets[0]),
            /** @type {number} */ (second?.contentOffsets[0]),
        ]);
        expect(mixed[1] - mixed[0]).toBeGreaterThan(0xfffffffe);
        expect(session.needsInlineBlockOffsetAliasing(mixed, 'raw-block-v4')).toBe(true);
        const aliased = await session.aliasInlineBlockOffsetsIfNeeded(mixed, 'raw-block-v4');
        expect(aliased).not.toBeNull();
        const aliasedOffsets = /** @type {{offsets: Float64Array, dictNames: string|(string|null)[]}} */ (aliased).offsets;
        expect(Math.abs(aliasedOffsets[1] - aliasedOffsets[0])).toBeLessThanOrEqual(0xfffffffe);
        session.close();

        // Clear caches to verify cold OPFS reads of both aliased headers and backward-compatible raw-block-v3.
        blockStore.clearCache();
        expect(await blockStore.read(aliasedOffsets[0], e0.byteLength, 'raw-block-v4')).toStrictEqual(e0);
        expect(await blockStore.read(aliasedOffsets[1], e1.byteLength, 'raw-block-v4')).toStrictEqual(e1);
        const batch = await blockStore.readDetailedBatch([
            {contentOffset: aliasedOffsets[0], contentLength: e0.byteLength, contentDictName: 'raw-block-v4'},
            {contentOffset: aliasedOffsets[1], contentLength: e1.byteLength, contentDictName: 'raw-block-v4'},
        ]);
        expect(batch.map((item) => (item.status === 'ok' ? item.bytes : null))).toStrictEqual([e0, e1]);

        // Verify backward-compatible raw-block-v3 append and read still succeed.
        const v3Entry = new TextEncoder().encode('legacy-packed-v3-entry'.repeat(4));
        const v3Result = await blockStore.tryAppend([v3Entry], null, true, true, true, false);
        expect(v3Result?.contentDictName).toBe('raw-block-v3');
        blockStore.clearCache();
        expect(await blockStore.read(/** @type {number} */ (v3Result?.contentOffsets[0]), v3Entry.byteLength, 'raw-block-v3')).toStrictEqual(v3Entry);
    });

    test('scopes inline aliasing to activeIndexes, converts mixed raw-block-v4 + raw-v6 chunks to raw-block-v2, and leases readContextProvider', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const session = blockStore.beginImportSession();

        // Append > 64 KiB of raw content so a subsequent raw-block-v4 offset is > 0xfffffffe away from byte 0.
        const rawEntry = new TextEncoder().encode('plain-raw-v6-entry-payload');
        const rawSpans = await contentStore.appendBatch([rawEntry, new Uint8Array(96 * 1024)]);
        const rawOffset = rawSpans[0].offset;

        const inlineEntry = new TextEncoder().encode('inline-block-v4-entry-payload'.repeat(4));
        const inlineBlock = wrapCompressedTermContentBlock(inlineEntry);
        const inlineResult = await session.appendPrecompressedBlocks('MixedDict', {
            compressionDictName: null,
            blockBatches: [inlineBlock],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([inlineBlock.byteLength]),
            blockUncompressedLengths: new Uint32Array([inlineEntry.byteLength]),
            blockStartIndexes: new Uint32Array([0, 1]),
            uniqueLengths: new Uint32Array([inlineEntry.byteLength]),
            uncompressedBytes: inlineEntry.byteLength,
            compressedBytes: inlineBlock.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
        });
        expect(inlineResult?.contentDictName).toBe('raw-block-v4');
        const inlineOffset = /** @type {number} */ (inlineResult?.contentOffsets[0]);

        // Split-chunk activeIndexes ignores unresolved 0 slots in the shared dedup table.
        const splitOffsets = new Float64Array([inlineOffset, 0]);
        /** @type {(string|null)[]} */
        const splitDictNames = ['raw-block-v4', /** @type {string|null} */ (/** @type {unknown} */ (void 0))];
        expect(session.needsInlineBlockOffsetAliasing(splitOffsets, splitDictNames, new Uint32Array([0]))).toBe(false);

        // Mixed raw-block-v4 + raw-v6 converts only raw-block-v4 to raw-block-v2 physical offsets.
        const mixedOffsets = new Float64Array([rawOffset, inlineOffset]);
        /** @type {(string|null)[]} */
        const mixedDictNames = ['raw-v6', 'raw-block-v4'];
        expect(session.needsInlineBlockOffsetAliasing(mixedOffsets, mixedDictNames)).toBe(true);
        const remapped = await session.aliasInlineBlockOffsetsIfNeeded(mixedOffsets, mixedDictNames);
        expect(remapped).not.toBeNull();
        if (remapped === null) { return; }
        expect(remapped.offsets[0]).toBe(rawOffset);
        expect(Array.isArray(remapped.dictNames) ? remapped.dictNames[0] : null).toBe('raw-v6');
        expect(Array.isArray(remapped.dictNames) ? remapped.dictNames[1] : null).toBe('raw-block-v2');
        expect(Math.abs(remapped.offsets[1] - remapped.offsets[0])).toBeLessThanOrEqual(0xfffffffe);
        session.close();

        blockStore.clearCache();
        expect(await blockStore.read(remapped.offsets[1], inlineEntry.byteLength, 'raw-block-v2')).toStrictEqual(inlineEntry);

        // readPackedBlockHeaderBytes must lease and release _readContextProvider.
        let leased = 0;
        let released = 0;
        const fakeHeader = new Uint8Array(16).fill(0x5a);
        blockStore.setReadContextProvider(() => {
            ++leased;
            return {
                async readSlice() { return fakeHeader; },
                async readSlicesDetailed() { return []; },
                async resolveFrame() { return null; },
                fork() { throw new Error('unexpected fork'); },
                release() { ++released; },
            };
        });
        blockStore.clearCache();
        const readHeader = await blockStore.readPackedBlockHeaderBytes(128);
        expect(readHeader).toStrictEqual(fakeHeader);
        expect(leased).toBe(1);
        expect(released).toBe(1);
    });

    test('packs, persists, checkpoint-reads, unpacks, and validates corruption on raw-block-v5 (MBC5) columnar blocks', async () => {
        const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(wasmBytes);
        const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));

        const encoder = new TextEncoder();
        const entryCount = 320; // > 256 so 256-entry checkpoints are exercised
        /** @type {Uint8Array[]} */
        const rawEntries = [];
        let totalRawBytes = 0;
        for (let i = 0; i < entryCount; ++i) {
            const rules = i % 3 === 0 ? 'v5r' : (i % 3 === 1 ? 'n' : '');
            const defTags = i % 5 === 0 ? 'n' : 'v5r';
            const termTags = i % 7 === 0 ? 'P' : '';
            const glossary = `["entry-${i}-definition-payload-for-columnar-block"]`;
            const body = encoder.encode(`${rules}\0${defTags}\0${termTags}\0${glossary}`);
            const entry = new Uint8Array(4 + body.byteLength);
            entry[0] = 0x4d;
            entry[1] = 0x42;
            entry[2] = 0x52;
            entry[3] = 0x36;
            entry.set(body, 4);
            rawEntries.push(entry);
            totalRawBytes += entry.byteLength;
        }
        const source = new Uint8Array(totalRawBytes);
        const contentMeta = new Uint32Array(entryCount * 4);
        let cursor = 0;
        for (let i = 0; i < entryCount; ++i) {
            source.set(rawEntries[i], cursor);
            contentMeta[i * 4] = cursor;
            contentMeta[i * 4 + 1] = rawEntries[i].byteLength;
            contentMeta[i * 4 + 2] = (i + 1) * 2654435761 >>> 0;
            contentMeta[i * 4 + 3] = (i + 7) * 2246822519 >>> 0;
            cursor += rawEntries[i].byteLength;
        }

        const packed = packColumnarContentBlocksNative(wasm, {
            source,
            contentMeta,
            uniqueRowIndexes: new Uint32Array(0),
            uniqueCount: entryCount,
            useUniqueMeta: true,
            targetBytes: 1024 * 1024,
        });
        expect(packed).not.toBeNull();
        if (packed === null) { return; }
        expect(packed.blockUncompressedLengths.length).toBe(1);

        // Verify fallback lossless unpacking reproduces every canonical MBR6 entry byte-for-byte.
        const block0 = packed.packedBuffer.subarray(packed.blockOffsets[0], packed.blockOffsets[0] + packed.blockUncompressedLengths[0]);
        const unpacked = unpackColumnarContentBlocksToEntries([block0], packed.blockStartIndexes, entryCount);
        for (let i = 0; i < entryCount; ++i) {
            expect(unpacked.buffer.subarray(unpacked.offsets[i], unpacked.offsets[i] + unpacked.lengths[i])).toStrictEqual(rawEntries[i]);
        }

        // Persist as raw-block-v5 through TermContentBlockStore and verify O(1) checkpoint reads.
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const session = blockStore.beginImportSession();
        const wrappedBlock = wrapCompressedTermContentBlock(block0);
        const uniqueLengths = new Uint32Array(entryCount).fill(1);
        const persisted = await session.appendPrecompressedBlocks('jmdict', {
            compressionDictName: null,
            blockBatches: [wrappedBlock],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([wrappedBlock.byteLength]),
            blockUncompressedLengths: packed.blockUncompressedLengths,
            blockStartIndexes: packed.blockStartIndexes,
            uniqueLengths,
            uniqueHash1s: packed.uniqueHash1s,
            uniqueHash2s: packed.uniqueHash2s,
            uncompressedBytes: block0.byteLength,
            compressedBytes: wrappedBlock.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
            columnarBlocks: true,
        });
        session.close();
        expect(persisted).not.toBeNull();
        if (persisted === null) { return; }
        expect(persisted.contentDictName).toBe('raw-block-v5');

        blockStore.clearCache();
        for (const idx of [0, 1, 127, 255, 256, 257, entryCount - 1]) {
            expect(await blockStore.read(persisted.contentOffsets[idx], 1, 'raw-block-v5')).toStrictEqual(rawEntries[idx]);
        }
        const batch = await blockStore.readDetailedBatch([0, 255, 256, entryCount - 1].map((idx) => ({
            contentOffset: persisted.contentOffsets[idx],
            contentLength: 1,
            contentDictName: 'raw-block-v5',
        })));
        expect(batch.map((r) => r.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
        expect(batch[2].status === 'ok' ? batch[2].bytes : null).toStrictEqual(rawEntries[256]);

        // Corruption rejection checks on unpackColumnarContentBlocksToEntries.
        const badMagic = new Uint8Array(block0);
        badMagic[0] ^= 0xff;
        expect(() => unpackColumnarContentBlocksToEntries([badMagic], packed.blockStartIndexes, entryCount)).toThrow(/invalid/);

        const badStride = new Uint8Array(block0);
        new DataView(badStride.buffer, badStride.byteOffset, 24).setUint32(20, 128, true);
        expect(() => unpackColumnarContentBlocksToEntries([badStride], packed.blockStartIndexes, entryCount)).toThrow(/invalid/);

        const truncatedGloss = block0.slice(0, block0.byteLength - 1);
        expect(() => unpackColumnarContentBlocksToEntries([truncatedGloss], packed.blockStartIndexes, entryCount)).toThrow(/glossary|invalid/);

        // Reject short uniqueRowIndexes when useUniqueMeta is false (prevents OOB WASM read).
        expect(packColumnarContentBlocksNative(wasm, {
            source,
            contentMeta,
            uniqueRowIndexes: new Uint32Array([0]),
            uniqueCount: 10,
            useUniqueMeta: false,
            targetBytes: 1024 * 1024,
        })).toBeNull();

        // Reject malformed columnar block where blockUncompressedLengths[b] < countInBlock before any OPFS append.
        const freshContentStore = new TermContentOpfsStore();
        let appendCalls = 0;
        freshContentStore.appendBatchWithDerivedChunks = async () => {
            ++appendCalls;
            throw new Error('Unexpected OPFS append');
        };
        const freshBlockStore = new TermContentBlockStore(freshContentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const badSession = freshBlockStore.beginImportSession();
        await expect(badSession.appendPrecompressedBlocks('jmdict', {
            compressionDictName: null,
            blockBatches: [wrappedBlock],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([wrappedBlock.byteLength]),
            blockUncompressedLengths: new Uint32Array([24]),
            blockStartIndexes: new Uint32Array([0, 30]),
            uniqueLengths: new Uint32Array(30).fill(1),
            uniqueHash1s: new Uint32Array(30),
            uniqueHash2s: new Uint32Array(30),
            uncompressedBytes: 24,
            compressedBytes: wrappedBlock.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
            columnarBlocks: true,
        })).rejects.toThrow(/geometry is invalid/);
        badSession.close();
        expect(appendCalls).toBe(0);
    });

    test('packColumnarContentBlocksNative does not double-count rawUncompressedBytes on MBC5_MAX_UNIQUE_META split', async () => {
        const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(wasmBytes);
        const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));
        const entryCount = 16385;
        const encoder = new TextEncoder();
        const parts = [];
        let totalBytes = 0;
        for (let i = 0; i < entryCount; ++i) {
            const body = encoder.encode(`\0t${i}\0\0["g"]`);
            const entry = new Uint8Array(4 + body.byteLength);
            entry[0] = 0x4d;
            entry[1] = 0x42;
            entry[2] = 0x52;
            entry[3] = 0x36;
            entry.set(body, 4);
            parts.push(entry);
            totalBytes += entry.byteLength;
        }
        const source = new Uint8Array(totalBytes);
        const contentMeta = new Uint32Array(entryCount * 4);
        let cursor = 0;
        for (let i = 0; i < entryCount; ++i) {
            const entry = parts[i];
            source.set(entry, cursor);
            contentMeta[i * 4 + 0] = cursor;
            contentMeta[i * 4 + 1] = entry.byteLength;
            contentMeta[i * 4 + 2] = (i + 1) >>> 0;
            contentMeta[i * 4 + 3] = (i + 100001) >>> 0;
            cursor += entry.byteLength;
        }
        const packed = packColumnarContentBlocksNative(wasm, {
            source,
            contentMeta,
            uniqueRowIndexes: new Uint32Array(0),
            uniqueCount: entryCount,
            useUniqueMeta: true,
            targetBytes: 16 * 1024 * 1024,
        });
        expect(packed).not.toBeNull();
        if (packed === null) { return; }
        expect([...packed.blockStartIndexes]).toEqual([0, 16384, 16385]);
        expect(packed.rawUncompressedBytes).toBe(totalBytes);
    });

    test('aliasInlineBlockOffsetsIfNeeded aliases mixed raw-block-v5 + non-inline chunks spanning >= 4096 header slots', async () => {
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const session = blockStore.beginImportSession();
        // Create two raw-block-v5 header slots >= 4096 slots (>= 65,536 bytes) apart.
        const hdr1 = new Uint8Array(16).fill(0x11);
        const hdr2 = new Uint8Array(16).fill(0x22);
        const slot1 = await blockStore.appendInlineBlockHeaderAliases([hdr1]);
        expect(slot1).not.toBeNull();
        await contentStore.appendBatch([new Uint8Array(70 * 1024)]);
        const slot2 = await blockStore.appendInlineBlockHeaderAliases([hdr2]);
        expect(slot2).not.toBeNull();
        if (slot1 === null || slot2 === null) { return; }
        expect(slot2 - slot1).toBeGreaterThanOrEqual(4096);

        const off1 = (slot1 * 0x100000) + 5;
        const off2 = (slot2 * 0x100000) + 7;
        const mixedOffsets = new Float64Array([off1, 64, off2]);
        /** @type {(string|null)[]} */
        const mixedDictNames = ['raw-block-v5', 'raw-v6', 'raw-block-v5'];
        expect(session.needsInlineBlockOffsetAliasing(mixedOffsets, mixedDictNames)).toBe(true);
        const remapped = await session.aliasInlineBlockOffsetsIfNeeded(mixedOffsets, mixedDictNames);
        expect(remapped).not.toBeNull();
        if (remapped === null) { return; }
        // Non-inline raw-v6 offset stays untouched; raw-block-v5 offsets are aliased into adjacent slots.
        expect(remapped.offsets[1]).toBe(64);
        expect(Math.abs(remapped.offsets[2] - remapped.offsets[0])).toBeLessThanOrEqual(0xfffffffe);
        expect(Array.isArray(remapped.dictNames) ? remapped.dictNames : null).toEqual(['raw-block-v5', 'raw-v6', 'raw-block-v5']);
        session.close();
    });

    test('readDetailedBatch extracts sorted multi-checkpoint, duplicate, and out-of-bounds MBC5 entries accurately', async () => {
        const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(wasmBytes);
        const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));

        const encoder = new TextEncoder();
        const entryCount = 600; // > 2 checkpoints (stride 256)
        /** @type {Uint8Array[]} */
        const rawEntries = [];
        let totalRawBytes = 0;
        for (let i = 0; i < entryCount; ++i) {
            const body = encoder.encode(`r${i % 4}\0d${i % 5}\0t${i % 3}\0["batch-entry-${i}"]`);
            const entry = new Uint8Array(4 + body.byteLength);
            entry[0] = 0x4d;
            entry[1] = 0x42;
            entry[2] = 0x52;
            entry[3] = 0x36;
            entry.set(body, 4);
            rawEntries.push(entry);
            totalRawBytes += entry.byteLength;
        }
        const source = new Uint8Array(totalRawBytes);
        const contentMeta = new Uint32Array(entryCount * 4);
        let cursor = 0;
        for (let i = 0; i < entryCount; ++i) {
            source.set(rawEntries[i], cursor);
            contentMeta[i * 4] = cursor;
            contentMeta[i * 4 + 1] = rawEntries[i].byteLength;
            contentMeta[i * 4 + 2] = (i + 1) * 2654435761 >>> 0;
            contentMeta[i * 4 + 3] = (i + 11) * 2246822519 >>> 0;
            cursor += rawEntries[i].byteLength;
        }
        const packed = packColumnarContentBlocksNative(wasm, {
            source,
            contentMeta,
            uniqueRowIndexes: new Uint32Array(0),
            uniqueCount: entryCount,
            useUniqueMeta: true,
            targetBytes: 2 * 1024 * 1024,
        });
        expect(packed).not.toBeNull();
        if (packed === null) { return; }
        const block0 = packed.packedBuffer.subarray(packed.blockOffsets[0], packed.blockOffsets[0] + packed.blockUncompressedLengths[0]);
        const wrappedBlock = wrapCompressedTermContentBlock(block0);
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const session = blockStore.beginImportSession();
        const persisted = await session.appendPrecompressedBlocks('jmdict', {
            compressionDictName: null,
            blockBatches: [wrappedBlock],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([wrappedBlock.byteLength]),
            blockUncompressedLengths: packed.blockUncompressedLengths,
            blockStartIndexes: packed.blockStartIndexes,
            uniqueLengths: new Uint32Array(entryCount).fill(1),
            uniqueHash1s: packed.uniqueHash1s,
            uniqueHash2s: packed.uniqueHash2s,
            uncompressedBytes: block0.byteLength,
            compressedBytes: wrappedBlock.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
            columnarBlocks: true,
        });
        session.close();
        expect(persisted).not.toBeNull();
        if (persisted === null) { return; }

        blockStore.clearCache();
        // Mix reverse order, duplicates, checkpoint boundaries, and an out-of-bounds entry index.
        const requested = [599, 256, 0, 255, 512, 256, 511, 1, 599, 257];
        const baseSlotOffset = Math.floor(persisted.contentOffsets[0] / 0x100000) * 0x100000;
        const batchRequests = requested.map((idx) => ({
            contentOffset: persisted.contentOffsets[idx],
            contentLength: 1,
            contentDictName: 'raw-block-v5',
        }));
        batchRequests.push({
            contentOffset: baseSlotOffset + entryCount + 5,
            contentLength: 1,
            contentDictName: 'raw-block-v5',
        });
        const results = await blockStore.readDetailedBatch(batchRequests);
        for (let i = 0; i < requested.length; ++i) {
            const result = results[i];
            expect(result.status).toBe('ok');
            expect(result.status === 'ok' ? result.bytes : null).toStrictEqual(rawEntries[requested[i]]);
        }
        expect(results[requested.length].status).toBe('corrupt');
    });

    test('reuses _packedBlockHeaderCache for packed-block lookups without redundant OPFS header reads', async () => {
        const entryBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const wrappedBlock = wrapCompressedTermContentBlock(entryBytes);
        const headerOffset = 100;
        const blockOffset = headerOffset + RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES + RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES;
        const headerBytes = new Uint8Array(RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES);
        writeRawTermContentPackedBlockHeader(
            new DataView(headerBytes.buffer),
            0,
            blockOffset,
            wrappedBlock.byteLength,
            entryBytes.byteLength,
        );
        const refOffset = headerOffset + RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
        const refWord = new Uint8Array(RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES);
        new DataView(refWord.buffer).setUint32(0, 0, true);
        const sliceCalls = /** @type {Array<Array<{offset: number, length: number}>>} */ ([]);
        const singleReadCalls = /** @type {Array<{offset: number, length: number}>} */ ([]);
        const contentStore = /** @type {import('../ext/js/dictionary/term-content-opfs-store.js').TermContentOpfsStore} */ (/** @type {unknown} */ ({
            readSlicesDetailed: vi.fn(async (/** @type {Array<{offset: number, length: number}>} */ spans) => {
                sliceCalls.push(spans);
                return spans.map(({offset, length}) => {
                    if (offset === refOffset && length === RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES) {
                        return {status: 'ok', bytes: refWord};
                    }
                    if (offset === blockOffset && length === wrappedBlock.byteLength) {
                        return {status: 'ok', bytes: wrappedBlock};
                    }
                    return {status: 'unavailable'};
                });
            }),
            readSlice: vi.fn(async (/** @type {number} */ offset, /** @type {number} */ length) => {
                singleReadCalls.push({offset, length});
                if (offset === blockOffset && length === wrappedBlock.byteLength) {
                    return wrappedBlock;
                }
                return null;
            }),
        }));
        const blockStore = new TermContentBlockStore(contentStore);
        blockStore.cachePackedBlockHeader(headerOffset, headerBytes);
        const results = await blockStore.readDetailedBatch([{
            contentOffset: refOffset,
            contentLength: entryBytes.byteLength,
            contentDictName: 'raw-block-v3',
        }]);
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({status: 'ok', bytes: entryBytes});
        // Header offset 100 must never be requested from OPFS when cached.
        for (const call of sliceCalls) {
            expect(call.some((span) => span.offset === headerOffset)).toBe(false);
        }
        expect(singleReadCalls.some((span) => span.offset === headerOffset)).toBe(false);
    });

    test('round-trips MBC5_FLAG_COMPACT_KANA with Hiragana, Katakana, Kanji, Emoji, and delta>=128 backrefs', async () => {
        const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(wasmBytes, {});
        const exports = /** @type {Record<string, unknown>} */ (instance.exports);
        const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (exports);
        const encoder = new TextEncoder();
        const repeatedGlossary = '["にほんごのじしょ・カタカナテスト🎉漢字かな混じり文"]';
        const rawEntries = Array.from({length: 160}, (_, idx) => {
            const gloss = (idx === 0 || idx === 150) ?
                repeatedGlossary :
                `["ひらがな${idx}カタカナアイウエオ漢字🍣"]`;
            return encoder.encode(`MBR6r${idx}\0d0\0t0\0${gloss}`);
        });
        const totalBytes = rawEntries.reduce((sum, e) => sum + e.byteLength, 0);
        const source = new Uint8Array(totalBytes);
        const contentMeta = new Uint32Array(rawEntries.length * 4);
        let pos = 0;
        for (let i = 0; i < rawEntries.length; ++i) {
            source.set(rawEntries[i], pos);
            contentMeta[i * 4] = pos;
            contentMeta[i * 4 + 1] = rawEntries[i].byteLength;
            contentMeta[i * 4 + 2] = i + 1;
            contentMeta[i * 4 + 3] = (i + 1) * 7;
            pos += rawEntries[i].byteLength;
        }
        const packed = packColumnarContentBlocksNative(wasm, {
            source,
            contentMeta,
            uniqueRowIndexes: new Uint32Array(0),
            uniqueCount: rawEntries.length,
            useUniqueMeta: true,
            targetBytes: 2 * 1024 * 1024,
            compactDedup: true,
            compactKana: true,
        });
        expect(packed).not.toBeNull();
        if (packed === null) { return; }
        const block0 = packed.packedBuffer.subarray(packed.blockOffsets[0], packed.blockOffsets[0] + packed.blockUncompressedLengths[0]);
        const flagsWord = new DataView(block0.buffer, block0.byteOffset + 20, 4).getUint32(0, true);
        expect((flagsWord & 0x20000000) !== 0).toBe(true);
        expect(block0.byteLength).toBeLessThan(totalBytes);
        const unpacked = unpackColumnarContentBlocksToEntries([block0], packed.blockStartIndexes, rawEntries.length);
        for (let i = 0; i < rawEntries.length; ++i) {
            expect(unpacked.buffer.subarray(unpacked.offsets[i], unpacked.offsets[i] + unpacked.lengths[i])).toStrictEqual(rawEntries[i]);
        }
        // Single and batch readDetailedBatch paths must also match byte-for-byte.
        const wrappedBlock = wrapCompressedTermContentBlock(block0);
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const session = blockStore.beginImportSession();
        const persisted = await session.appendPrecompressedBlocks('jmdict', {
            compressionDictName: null,
            blockBatches: [wrappedBlock],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([wrappedBlock.byteLength]),
            blockUncompressedLengths: packed.blockUncompressedLengths,
            blockStartIndexes: packed.blockStartIndexes,
            uniqueLengths: new Uint32Array(rawEntries.length).fill(1),
            uniqueHash1s: packed.uniqueHash1s,
            uniqueHash2s: packed.uniqueHash2s,
            uncompressedBytes: block0.byteLength,
            compressedBytes: wrappedBlock.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
            columnarBlocks: true,
        });
        session.close();
        expect(persisted).not.toBeNull();
        if (persisted === null) { return; }
        blockStore.clearCache();
        const single = await blockStore.readDetailed(persisted.contentOffsets[150], 1, 'raw-block-v5');
        expect(single.status).toBe('ok');
        expect(single.status === 'ok' ? single.bytes : null).toStrictEqual(rawEntries[150]);
        const batch = await blockStore.readDetailedBatch([0, 1, 75, 150, 159].map((idx) => ({
            contentOffset: persisted.contentOffsets[idx],
            contentLength: 1,
            contentDictName: 'raw-block-v5',
        })));
        for (const [ri, idx] of [0, 1, 75, 150, 159].entries()) {
            expect(batch[ri].status).toBe('ok');
            expect(batch[ri].status === 'ok' ? batch[ri].bytes : null).toStrictEqual(rawEntries[idx]);
        }
        // Corrupt a compact-kana glossary byte to 0xf8 (invalid lead) and confirm rejection.
        const corrupt = new Uint8Array(block0);
        corrupt[corrupt.byteLength - 2] = 0xf8;
        expect(() => unpackColumnarContentBlocksToEntries([corrupt], packed.blockStartIndexes, rawEntries.length)).toThrow(/compact kana/i);
    });

    test('hasCachedInlineBlockHeader reports cached inline headers accurately and readDetailedBatch handles single cold block', async () => {
        const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(wasmBytes, {});
        const exports = /** @type {Record<string, unknown>} */ (instance.exports);
        const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (exports);
        const encoder = new TextEncoder();
        const rawEntries = [
            encoder.encode('MBR6r0\0d0\0t0\0["alpha"]'),
            encoder.encode('MBR6r1\0d0\0t0\0["beta"]'),
        ];
        const totalBytes = rawEntries.reduce((sum, e) => sum + e.byteLength, 0);
        const source = new Uint8Array(totalBytes);
        const contentMeta = new Uint32Array(rawEntries.length * 4);
        let pos = 0;
        for (let i = 0; i < rawEntries.length; ++i) {
            source.set(rawEntries[i], pos);
            contentMeta[i * 4] = pos;
            contentMeta[(i * 4) + 1] = rawEntries[i].byteLength;
            contentMeta[(i * 4) + 2] = i + 1;
            contentMeta[(i * 4) + 3] = (i + 1) * 7;
            pos += rawEntries[i].byteLength;
        }
        const packed = packColumnarContentBlocksNative(wasm, {
            source,
            contentMeta,
            uniqueRowIndexes: new Uint32Array(0),
            uniqueCount: rawEntries.length,
            useUniqueMeta: true,
            targetBytes: 64 * 1024,
            compactDedup: false,
            compactKana: false,
        });
        expect(packed).not.toBeNull();
        if (packed === null) { return; }
        const block0 = packed.packedBuffer.subarray(packed.blockOffsets[0], packed.blockOffsets[0] + packed.blockUncompressedLengths[0]);
        const wrappedBlock = wrapCompressedTermContentBlock(block0);
        const contentStore = new TermContentOpfsStore();
        const blockStore = new TermContentBlockStore(contentStore, {minInputBytes: 0, minSavingsRatio: -10});
        const session = blockStore.beginImportSession();
        const persisted = await session.appendPrecompressedBlocks('jmdict', {
            compressionDictName: null,
            blockBatches: [wrappedBlock],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([wrappedBlock.byteLength]),
            blockUncompressedLengths: packed.blockUncompressedLengths,
            blockStartIndexes: packed.blockStartIndexes,
            uniqueLengths: new Uint32Array(rawEntries.length).fill(1),
            uniqueHash1s: packed.uniqueHash1s,
            uniqueHash2s: packed.uniqueHash2s,
            uncompressedBytes: block0.byteLength,
            compressedBytes: wrappedBlock.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
            columnarBlocks: true,
        });
        session.close();
        expect(persisted).not.toBeNull();
        if (persisted === null) { return; }
        expect(blockStore.hasCachedInlineBlockHeader(persisted.contentOffsets[0], 'raw-block-v5')).toBe(true);
        expect(blockStore.hasCachedInlineBlockHeader(persisted.contentOffsets[0], 'raw')).toBe(false);
        blockStore.clearCache();
        expect(blockStore.hasCachedInlineBlockHeader(persisted.contentOffsets[0], 'raw-block-v5')).toBe(false);
        const single = await blockStore.readDetailedBatch([{
            contentOffset: persisted.contentOffsets[0],
            contentLength: 1,
            contentDictName: 'raw-block-v5',
        }]);
        expect(single).toHaveLength(1);
        expect(single[0].status).toBe('ok');
        expect(single[0].status === 'ok' ? single[0].bytes : null).toStrictEqual(rawEntries[0]);
    });

    test('pipelined cold-block read classifies transient direct-read rejections as temporarilyUnavailable and avoids unhandled rejections on partial null fallback', async () => {
        const makeStore = (/** @type {Array<{offset: number, length: number}>} */ refs) => {
            const refsBytes = refs.map(({offset, length}) => encodeRawTermContentBlockReference(
                offset,
                length,
                200 * 1024,
                0,
                16,
            ));
            const transientError = new DOMException('OPFS temporarily unreadable', 'NotReadableError');
            const store = {
                tryReadDirectColdSpanFromFile: vi.fn(),
                readSlicesDetailed: vi.fn(async (/** @type {Array<{offset: number, length: number}>} */ spans) => spans.map((span) => {
                    if (span.length === RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES) {
                        const idx = refs.findIndex((r, i) => span.offset === (i * 100));
                        if (idx >= 0) {
                            return {status: 'ok', bytes: refsBytes[idx]};
                        }
                    }
                    return {status: 'error', error: transientError};
                })),
                readSliceDetailed: vi.fn(async () => ({status: 'error', error: transientError})),
            };
            return {store, transientError};
        };

        const mockedGetReady = vi.mocked(getReadyTermContentDecodeWorkerCount);
        const mockedDispatch = vi.mocked(dispatchTermContentZstdDecodeWorker);
        mockedGetReady.mockReturnValue(2);
        mockedDispatch.mockReturnValue(null);
        try {
            // Test A: transient rejection from tryReadDirectColdSpanFromFile must
            // fall back through _getOrLoadBlock and report temporarilyUnavailable,
            // never corrupt, and must not deadlock waiting on remote dispatch.
            const {store: storeA, transientError: errA} = makeStore([
                {offset: 1000, length: 64},
                {offset: 2000, length: 64},
            ]);
            storeA.tryReadDirectColdSpanFromFile.mockImplementation(() => Promise.reject(errA));
            const blockStoreA = new TermContentBlockStore(/** @type {TermContentOpfsStore} */ (/** @type {unknown} */ (storeA)));
            const resA = await blockStoreA.readDetailedBatch([
                {contentOffset: 0, contentLength: 16, contentDictName: 'raw-block-v2:jmdict'},
                {contentOffset: 100, contentLength: 16, contentDictName: 'raw-block-v2:jmdict'},
            ]);
            expect(resA.map((r) => r.status)).toEqual(['temporarilyUnavailable', 'temporarilyUnavailable']);

            // Test B: partial null fallback (first promise rejects, second returns null)
            // must not leave an unhandled rejection and must fall back cleanly.
            const {store: storeB, transientError: errB} = makeStore([
                {offset: 1000, length: 64},
                {offset: 2000, length: 64},
            ]);
            let callIndex = 0;
            storeB.tryReadDirectColdSpanFromFile.mockImplementation(() => (callIndex++ === 0 ? Promise.reject(errB) : null));
            const blockStoreB = new TermContentBlockStore(/** @type {TermContentOpfsStore} */ (/** @type {unknown} */ (storeB)));
            const resB = await blockStoreB.readDetailedBatch([
                {contentOffset: 0, contentLength: 16, contentDictName: 'raw-block-v2:jmdict'},
                {contentOffset: 100, contentLength: 16, contentDictName: 'raw-block-v2:jmdict'},
            ]);
            expect(resB.map((r) => r.status)).toEqual(['temporarilyUnavailable', 'temporarilyUnavailable']);
            await new Promise((resolve) => { setTimeout(resolve, 0); });
        } finally {
            mockedGetReady.mockReturnValue(0);
            mockedDispatch.mockReturnValue(null);
        }
    });
});
