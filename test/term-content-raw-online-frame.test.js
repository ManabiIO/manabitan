/* SPDX-License-Identifier: GPL-3.0-or-later */

import {beforeEach, expect, test, vi} from 'vitest';
import {TermContentBlockStore, wrapCompressedTermContentBlock} from '../ext/js/dictionary/term-content-block-store.js';
import {decompressTermContentZstd} from '../ext/js/dictionary/zstd-term-content.js';
import {deferPromise} from '../ext/js/core/utilities.js';

vi.mock('../ext/js/dictionary/zstd-term-content.js', () => ({
    beginCompressWrappedTermContentZstdSpansBatch: vi.fn(),
    compressTermContentZstd: vi.fn(),
    compressWrappedTermContentZstdBatch: vi.fn(),
    compressWrappedTermContentZstdBlocks: vi.fn(),
    compressWrappedTermContentZstdSpansBatch: vi.fn(),
    decompressTermContentZstd: vi.fn((bytes) => bytes),
}));

beforeEach(() => { vi.mocked(decompressTermContentZstd).mockClear(); });

test('routes raw selector lookup through the immutable frame and keeps canonical bytes', async () => {
    const canonical = new Uint8Array([1, 2, 3]);
    const staged = wrapCompressedTermContentBlock(canonical);
    const sourceRead = vi.fn(async () => { throw new Error('Raw source should be resolved by the leased root'); });
    const frameRelease = vi.fn();
    const expectedIdentity = {kind: 'raw-entry',
        logicalOffset: 8,
        recordLength: canonical.byteLength,
        sourceStoredLength: canonical.byteLength,
        originalCodecId: null,
        expectedDecodedLength: canonical.byteLength,
        originalEnvelope: 'none'};
    const context = {
        findFrameOverride: vi.fn(async (query) => {
            expect(query).toEqual({kind: 'raw-entry', logicalOffset: 8, recordLength: canonical.byteLength, originalCodecId: null});
            return expectedIdentity;
        }),
        resolveFrame: vi.fn(async (identity) => {
            expect(identity).toEqual(expectedIdentity);
            return {bytes: staged,
                codecId: 'manabitan-zstd-' + 'a'.repeat(64),
                envelope: 'mbc2',
                decodedLength: canonical.byteLength,
                physicalKey: 'root:frame',
                release: frameRelease};
        }),
        readSlice: sourceRead,
        readSlicesDetailed: async () => [],
        fork() { return this; },
        release: vi.fn(),
    };
    const store = new TermContentBlockStore({readSlice: sourceRead});
    store.setReadContextProvider(() => context);

    await expect(store.readDetailed(8, canonical.byteLength, 'raw-v2')).resolves.toEqual({status: 'ok', bytes: canonical});
    expect(context.findFrameOverride).toHaveBeenCalledOnce();
    expect(context.resolveFrame).toHaveBeenCalledOnce();
    expect(sourceRead).not.toHaveBeenCalled();
    expect(decompressTermContentZstd).toHaveBeenCalledWith(
        canonical,
        'manabitan-zstd-' + 'a'.repeat(64),
        {defaultHeapSize: canonical.byteLength, maxOutputSize: canonical.byteLength, codecSource: 'immutable-layout'},
    );
    expect(frameRelease).toHaveBeenCalledOnce();
});

test('raw compatibility reads remain byte-for-byte when no immutable root is active', async () => {
    const canonical = new Uint8Array([7, 8, 9]);
    const readSlice = vi.fn(async (offset, length) => canonical.slice(offset, offset + length));
    const store = new TermContentBlockStore({readSlice});
    await expect(store.readDetailed(0, canonical.byteLength, 'raw-v3')).resolves.toEqual({status: 'ok', bytes: canonical});
    expect(readSlice).toHaveBeenCalledWith(0, canonical.byteLength);
    expect(decompressTermContentZstd).not.toHaveBeenCalled();
});

test('single raw read falls back to import staging when its leased root has no frame window', async () => {
    const staging = new Uint8Array([4, 5, 6]);
    const findFrameOverride = vi.fn(async () => null);
    const context = {
        logicalHighWater: 3,
        findFrameOverride,
        readSlice: vi.fn(async (offset, length) => staging.slice(offset - 3, offset - 3 + length)),
        readSlicesDetailed: async () => [],
        fork() { return this; },
        release: vi.fn(),
    };
    const store = new TermContentBlockStore({readSlice: async () => null});
    store.setReadContextProvider(() => context);
    await expect(store.readDetailed(3, 3, 'raw-v2')).resolves.toEqual({status: 'ok', bytes: staging});
    expect(findFrameOverride).toHaveBeenCalledOnce();
    expect(context.readSlice).toHaveBeenCalledWith(3, 3);
});

test('batches ordinary raw slices while resolving only mixed raw overrides through frames', async () => {
    const direct = new Uint8Array([1, 2, 3]);
    const compressed = new Uint8Array([4, 5, 6]);
    const overrideIdentity = {kind: 'raw-entry',
        logicalOffset: 3,
        recordLength: compressed.byteLength,
        sourceStoredLength: compressed.byteLength,
        originalCodecId: null,
        expectedDecodedLength: compressed.byteLength,
        originalEnvelope: 'none'};
    const release = vi.fn();
    const readSlicesDetailed = vi.fn(async () => [{status: 'ok', bytes: direct}]);
    const context = {
        findFrameOverride: async ({logicalOffset}) => (logicalOffset === 3 ? overrideIdentity : null),
        resolveFrame: async () => ({bytes: wrapCompressedTermContentBlock(compressed),
            codecId: 'manabitan-zstd-' + 'c'.repeat(64),
            envelope: 'mbc2',
            decodedLength: compressed.byteLength,
            physicalKey: 'root:raw-override',
            release}),
        readSlice: async () => { throw new Error('The root should provide batched direct reads'); },
        readSlicesDetailed,
        fork() { return this; },
        release: vi.fn(),
    };
    const store = new TermContentBlockStore({readSlice: async () => { throw new Error('Unexpected source read'); }});
    store.setReadContextProvider(() => context);
    const result = await store.readDetailedBatch([
        {contentOffset: 0, contentLength: direct.byteLength, contentDictName: 'raw-v2'},
        {contentOffset: 3, contentLength: compressed.byteLength, contentDictName: 'raw-v4'},
    ]);
    expect(result).toEqual([{status: 'ok', bytes: direct}, {status: 'ok', bytes: compressed}]);
    expect(readSlicesDetailed).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(decompressTermContentZstd).toHaveBeenCalledOnce();
});

test('batched raw read falls back to import staging when a span starts at the leased high-water mark', async () => {
    const staging = new Uint8Array([4, 5, 6]);
    const context = {
        logicalHighWater: 3,
        findFrameOverride: vi.fn(async () => null),
        readSlice: vi.fn(async (offset, length) => staging.slice(offset - 3, offset - 3 + length)),
        readSlicesDetailed: vi.fn(async (requests) => requests.map(({offset, length}) => ({status: 'ok', bytes: staging.slice(offset - 3, offset - 3 + length)}))),
        fork() { return this; },
        release: vi.fn(),
    };
    const store = new TermContentBlockStore({readSlice: async () => null});
    store.setReadContextProvider(() => context);
    await expect(store.readDetailedBatch([{contentOffset: 3, contentLength: 3, contentDictName: 'raw-v2'}]))
        .resolves.toEqual([{status: 'ok', bytes: staging}]);
    expect(context.findFrameOverride).toHaveBeenCalledOnce();
    expect(context.readSlicesDetailed).toHaveBeenCalledWith([{offset: 3, length: 3}]);
});

test('an in-flight raw read keeps its old root while later reads observe cutover', async () => {
    const canonical = new Uint8Array([4, 5, 6]);
    const staged = wrapCompressedTermContentBlock(canonical);
    const identity = {kind: 'raw-entry',
        logicalOffset: 40,
        recordLength: canonical.byteLength,
        sourceStoredLength: canonical.byteLength,
        originalCodecId: null,
        expectedDecodedLength: canonical.byteLength,
        originalEnvelope: 'none'};
    const start = deferPromise();
    const releaseOld = deferPromise();
    const oldContext = {
        findFrameOverride: async () => {
            start.resolve();
            await releaseOld.promise;
            return null;
        },
        readSlice: async () => canonical,
        readSlicesDetailed: async () => [],
        fork() { return this; },
        release: vi.fn(),
    };
    const newFrameRelease = vi.fn();
    const newContext = {
        findFrameOverride: async () => identity,
        resolveFrame: async () => ({bytes: staged,
            codecId: 'manabitan-zstd-' + 'b'.repeat(64),
            envelope: 'mbc2',
            decodedLength: canonical.byteLength,
            physicalKey: 'new-root:compressed',
            release: newFrameRelease}),
        readSlice: async () => { throw new Error('New raw source should come from its root replacement'); },
        readSlicesDetailed: async () => [],
        fork() { return this; },
        release: vi.fn(),
    };
    const sourceRead = vi.fn(async () => { throw new Error('Unexpected unleased raw read'); });
    const store = new TermContentBlockStore({readSlice: sourceRead});
    store.setReadContextProvider(() => oldContext);
    const oldRead = store.readDetailed(identity.logicalOffset, identity.recordLength, 'raw-v6');
    await start.promise;
    store.setReadContextProvider(() => newContext);
    releaseOld.resolve();
    await expect(oldRead).resolves.toEqual({status: 'ok', bytes: canonical});

    store.clearCache();
    await expect(store.readDetailed(identity.logicalOffset, identity.recordLength, 'raw-v6'))
        .resolves.toEqual({status: 'ok', bytes: canonical});
    expect(newFrameRelease).toHaveBeenCalledOnce();
    expect(sourceRead).not.toHaveBeenCalled();
});
