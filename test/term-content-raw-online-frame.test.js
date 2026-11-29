/* SPDX-License-Identifier: GPL-3.0-or-later */

import {beforeEach, expect, test, vi} from 'vitest';
import {TermContentBlockStore, wrapCompressedTermContentBlock} from '../ext/js/dictionary/term-content-block-store.js';
import {TermContentOpfsStore} from '../ext/js/dictionary/term-content-opfs-store.js';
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

/**
 * @param {(offset: number, length: number) => Promise<Uint8Array|null>} readSlice
 * @returns {TermContentBlockStore}
 */
function createStore(readSlice) {
    const contentStore = new TermContentOpfsStore();
    vi.spyOn(contentStore, 'readSlice').mockImplementation(readSlice);
    return new TermContentBlockStore(contentStore);
}

test('routes raw selector lookup through the immutable frame and keeps canonical bytes', async () => {
    /** @type {Uint8Array} */
    const canonical = new Uint8Array([1, 2, 3]);
    const staged = wrapCompressedTermContentBlock(canonical);
    const sourceRead = vi.fn(async () => { throw new Error('Raw source should be resolved by the leased root'); });
    const frameRelease = vi.fn();
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentFrameIdentity} */
    const expectedIdentity = {kind: 'raw-entry',
        logicalOffset: 8,
        recordLength: canonical.byteLength,
        sourceStoredLength: canonical.byteLength,
        originalCodecId: null,
        expectedDecodedLength: canonical.byteLength,
        originalEnvelope: 'none'};
    const findFrameOverrideCallback = /** @type {NonNullable<import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext['findFrameOverride']>} */ (async (/** @type {{kind: 'legacy-entry'|'raw-entry', logicalOffset: number, recordLength: number, originalCodecId: string|null}} */ query) => {
        expect(query).toEqual({kind: 'raw-entry', logicalOffset: 8, recordLength: canonical.byteLength, originalCodecId: null});
        return expectedIdentity;
    });
    const findFrameOverride = vi.fn(findFrameOverrideCallback);
    const resolveFrameCallback = /** @type {NonNullable<import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext['resolveFrame']>} */ (async (/** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentFrameIdentity} */ identity) => {
        expect(identity).toEqual(expectedIdentity);
        return /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentResolvedFrame} */ ({bytes: staged,
            codecId: 'manabitan-zstd-' + 'a'.repeat(64),
            envelope: 'mbc2',
            decodedLength: canonical.byteLength,
            physicalKey: 'root:frame',
            release: frameRelease});
    });
    const resolveFrame = vi.fn(resolveFrameCallback);
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext} */
    const context = {
        findFrameOverride,
        resolveFrame,
        readSlice: sourceRead,
        readSlicesDetailed: async () => [],
        fork() { return this; },
        release: vi.fn(),
    };
    const store = createStore(sourceRead);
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
    /** @type {Uint8Array} */
    const canonical = new Uint8Array([7, 8, 9]);
    const readSliceCallback = /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext['readSlice']} */ (async (offset, length) => canonical.slice(offset, offset + length));
    const readSlice = vi.fn(readSliceCallback);
    const store = createStore(readSlice);
    await expect(store.readDetailed(0, canonical.byteLength, 'raw-v3')).resolves.toEqual({status: 'ok', bytes: canonical});
    expect(readSlice).toHaveBeenCalledWith(0, canonical.byteLength);
    expect(decompressTermContentZstd).not.toHaveBeenCalled();
});

test('single raw read falls back to import staging when its leased root has no frame window', async () => {
    /** @type {Uint8Array} */
    const staging = new Uint8Array([4, 5, 6]);
    const findFrameOverride = vi.fn(async () => null);
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext} */
    const context = {
        logicalHighWater: 3,
        findFrameOverride,
        readSlice: vi.fn(/** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext['readSlice']} */ (async (offset, length) => staging.slice(offset - 3, offset - 3 + length))),
        readSlicesDetailed: async () => [],
        resolveFrame: async () => null,
        fork() { return this; },
        release: vi.fn(),
    };
    const store = createStore(async () => null);
    store.setReadContextProvider(() => context);
    await expect(store.readDetailed(3, 3, 'raw-v2')).resolves.toEqual({status: 'ok', bytes: staging});
    expect(findFrameOverride).toHaveBeenCalledOnce();
    expect(context.readSlice).toHaveBeenCalledWith(3, 3);
});

test('batches ordinary raw slices while resolving only mixed raw overrides through frames', async () => {
    /** @type {Uint8Array} */
    const direct = new Uint8Array([1, 2, 3]);
    /** @type {Uint8Array} */
    const compressed = new Uint8Array([4, 5, 6]);
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentFrameIdentity} */
    const overrideIdentity = {kind: 'raw-entry',
        logicalOffset: 3,
        recordLength: compressed.byteLength,
        sourceStoredLength: compressed.byteLength,
        originalCodecId: null,
        expectedDecodedLength: compressed.byteLength,
        originalEnvelope: 'none'};
    const release = vi.fn();
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext['readSlicesDetailed']} */
    const readSlicesDetailed = vi.fn(/** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext['readSlicesDetailed']} */ (async () => [{status: /** @type {const} */ ('ok'), bytes: direct}]));
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext} */
    const context = {
        findFrameOverride: async (/** @type {{logicalOffset: number}} */ {logicalOffset}) => (logicalOffset === 3 ? overrideIdentity : null),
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
    const store = createStore(async () => { throw new Error('Unexpected source read'); });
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
    /** @type {Uint8Array} */
    const staging = new Uint8Array([4, 5, 6]);
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext} */
    const context = {
        logicalHighWater: 3,
        findFrameOverride: vi.fn(async () => null),
        readSlice: vi.fn(/** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext['readSlice']} */ (async (offset, length) => staging.slice(offset - 3, offset - 3 + length))),
        readSlicesDetailed: vi.fn(/** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext['readSlicesDetailed']} */ (async (requests) => requests.map(({offset, length}) => ({status: /** @type {const} */ ('ok'), bytes: staging.slice(offset - 3, offset - 3 + length)})))),
        resolveFrame: async () => null,
        fork() { return this; },
        release: vi.fn(),
    };
    const store = createStore(async () => null);
    store.setReadContextProvider(() => context);
    await expect(store.readDetailedBatch([{contentOffset: 3, contentLength: 3, contentDictName: 'raw-v2'}]))
        .resolves.toEqual([{status: 'ok', bytes: staging}]);
    expect(context.findFrameOverride).toHaveBeenCalledOnce();
    expect(context.readSlicesDetailed).toHaveBeenCalledWith([{offset: 3, length: 3}]);
});

test('an in-flight raw read keeps its old root while later reads observe cutover', async () => {
    /** @type {Uint8Array} */
    const canonical = new Uint8Array([4, 5, 6]);
    const staged = wrapCompressedTermContentBlock(canonical);
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentFrameIdentity} */
    const identity = {kind: 'raw-entry',
        logicalOffset: 40,
        recordLength: canonical.byteLength,
        sourceStoredLength: canonical.byteLength,
        originalCodecId: null,
        expectedDecodedLength: canonical.byteLength,
        originalEnvelope: 'none'};
    const start = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
    const releaseOld = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext} */
    const oldContext = {
        findFrameOverride: async () => {
            start.resolve();
            await releaseOld.promise;
            return null;
        },
        readSlice: async () => canonical,
        readSlicesDetailed: async () => [],
        resolveFrame: async () => null,
        fork() { return this; },
        release: vi.fn(),
    };
    const newFrameRelease = vi.fn();
    /** @type {import('../ext/js/dictionary/term-content-block-store.js').TermContentReadContext} */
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
    const store = createStore(sourceRead);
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
