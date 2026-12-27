/*
 * Copyright (C) 2026 Manabitan authors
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
import {describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {snapshotTermBankExperiments} from '../ext/js/dictionary/term-bank-experiments.js';
import {compressWrappedTermContentZstd, initializeTermContentZstd} from '../ext/js/dictionary/zstd-term-content.js';

/** @typedef {Parameters<DictionaryDatabase['_bulkAddArtifactTermsChunkWithContentDedup']>[0]} ArtifactChunk */
/** @typedef {NonNullable<ArtifactChunk['contentDedupPlan']> & {uniqueRowIndexes: Uint32Array}} ContentPlan */
/** @typedef {ArtifactChunk & {contentBytesBuffer: Uint8Array, contentMetaList: Uint32Array, contentUniqueIndexList: Uint32Array}} CompleteChunk */

/**
 * @returns {{chunk: CompleteChunk, plan: ContentPlan}}
 */
function createChunk() {
    const plan = /** @type {ContentPlan} */ ({
        uniqueCount: 2,
        sourceRowCount: 4,
        uniqueRowIndexes: new Uint32Array([0, 2]),
        resolvedFlags: new Uint8Array(2),
        resolvedOffsets: new Float64Array(2),
        resolvedLengths: new Uint32Array(2),
        resolvedDictNames: null,
        pendingEpochs: null,
        pendingIndexes: null,
        nextEpoch: 1,
        nextUnresolvedUniqueIndex: 0,
        persistedLookupRequired: null,
    });
    const chunk = /** @type {CompleteChunk} */ ({
        dictionary: 'Generic source',
        rowCount: 4,
        dictionaryTotalRows: 8,
        contentRowStart: 0,
        expressionBytesList: [],
        readingBytesList: [],
        readingEqualsExpressionList: new Uint8Array(4),
        scoreList: new Int32Array(4),
        sequenceList: new Int32Array([-1, -1, -1, -1]),
        contentBytesList: [],
        contentHash1List: new Uint32Array(0),
        contentHash2List: new Uint32Array(0),
        contentBytesBuffer: new Uint8Array([1, 2, 3, 4, 5, 6]),
        contentBytesBaseOffset: 0,
        contentMetaList: new Uint32Array([0, 3, 10, 20, 0, 3, 10, 20, 3, 3, 30, 40, 3, 3, 30, 40]),
        contentUniqueIndexList: new Uint32Array([0, 0, 1, 1]),
        contentDedupPlan: plan,
        useResolvedContentReferences: true,
        contentDictNameList: null,
        uniformContentDictName: 'raw-v6',
        termRecordPreinternedPlan: null,
    });
    return {chunk, plan};
}

/**
 * @param {import('dictionary-importer').ImportExperiments} [experiments]
 * @returns {{database: DictionaryDatabase, persist: ReturnType<typeof vi.fn>, append: ReturnType<typeof vi.fn>, run: (chunk: ArtifactChunk) => Promise<void>}}
 */
function createDatabase(experiments = {}) {
    const database = new DictionaryDatabase();
    database.setImportOptimizationFlags({
        ...experiments,
        termContentStorageMode: 'raw-bytes',
    });
    Reflect.set(database, '_bulkImportTransactionOpen', true);
    Reflect.set(Reflect.get(database, '_termRecordStore'), 'prepareArtifactChunkLookupIndexes', () => null);
    let nextOffset = 100;
    /** @type {Map<number, Uint8Array>} */
    const stored = new Map();
    const implementation = /** @type {DictionaryDatabase['_persistArtifactTermContent']} */ (async (_dictionary, _bytes, _names, _uniform, spans) => {
        if (spans === null) { throw new Error('Expected canonical content spans'); }
        const offsets = Float64Array.from(spans.offsets, (start, index) => {
            const offset = nextOffset;
            stored.set(offset, spans.buffer.slice(start, start + spans.lengths[index]));
            nextOffset += 100;
            return offset;
        });
        return {
            pendingOffsets: offsets,
            pendingLengths: new Uint32Array(spans.lengths),
            pendingResolvedDictNames: 'raw-v6',
            blockProfile: null,
        };
    });
    const persist = vi.fn(implementation);
    const append = vi.fn(async () => {});
    const read = /** @type {DictionaryDatabase['_readTermEntryContentBytesDetailed']} */ (async (offset, length) => {
        const bytes = stored.get(offset);
        if (typeof bytes === 'undefined' || bytes.byteLength !== length) { throw new Error('Missing persisted fixture content'); }
        return {status: 'ok', bytes};
    });
    Reflect.set(database, '_readTermEntryContentBytesDetailed', read);
    Reflect.set(database, '_persistArtifactTermContent', persist);
    Reflect.set(database, '_appendResolvedArtifactTermRecords', append);
    return {
        database,
        persist,
        append,
        run: async (chunk) => await Reflect.get(database, '_bulkAddArtifactTermsChunkWithContentDedup').call(database, chunk),
    };
}

/**
 * @param {DictionaryDatabase} database
 * @returns {import('../ext/js/dictionary/group-local-content-dedup-policy.js').GroupLocalContentDedupPolicy}
 */
function getPolicy(database) {
    const policy = Reflect.get(database, '_groupLocalContentDedupPolicy');
    if (policy === null) { throw new Error('Expected an active group-local policy'); }
    return policy;
}

describe('bounded source-group content dedup', () => {
    test('keeps the current sampled sparse-import path separate from the bounded journal', async () => {
        const {database, run} = createDatabase();
        const {chunk} = createChunk();
        const sample = {
            filter: new Uint32Array(1 << 17),
            sampledGroups: 0,
            sampledCandidates: 0,
            sampledHits: 0,
            possibleRepeatBytes: 0,
            stockCapacityHint: 0,
            groups: [],
        };
        chunk.isCompleteCompressedSourceGroup = true;
        Reflect.set(database, '_sparseTermContentSample', sample);
        await run(chunk);

        expect(Reflect.get(database, '_groupLocalContentDedupPolicy')).toBeNull();
        expect(sample.sampledGroups).toBe(1);
        expect(database.getLastBulkAddTermsMetrics()).toMatchObject({dedupGroupLocalChunkCount: 0, dedupPerGroupCount: 0});
    });

    test('enables the bounded default and resets an explicit global oracle for the next import', () => {
        expect(snapshotTermBankExperiments().experimentalGroupLocalContentDedup).toBe(true);
        expect(snapshotTermBankExperiments({experimentalGroupLocalContentDedup: true}).experimentalGroupLocalContentDedup).toBe(true);
        expect(snapshotTermBankExperiments({experimentalGroupLocalContentDedup: false}).experimentalGroupLocalContentDedup).toBe(false);
        expect(Reflect.get(new DictionaryDatabase(), '_experimentalGroupLocalContentDedup')).toBe(true);
        const {database} = createDatabase();
        const {chunk} = createChunk();
        const canUse = Reflect.get(database, '_canUseGroupLocalContentDedup').bind(database);
        expect(canUse(chunk)).toBe(true);
        database.setImportOptimizationFlags({termContentStorageMode: 'raw-bytes', experimentalGroupLocalContentDedup: false});
        expect(canUse(chunk)).toBe(false);
        database.setImportOptimizationFlags({termContentStorageMode: 'raw-bytes'});
        expect(canUse(chunk)).toBe(true);
    });

    test('explicit false uses exact global dedup for the entire source stream', async () => {
        const {database, persist, run} = createDatabase({experimentalGroupLocalContentDedup: false});
        const first = createChunk();
        const second = createChunk();
        await run(first.chunk);
        await run(second.chunk);
        expect(persist).toHaveBeenCalledTimes(1);
        expect(first.plan.resolvedOffsets).toEqual(new Float64Array([100, 200]));
        expect(second.plan.resolvedOffsets).toEqual(first.plan.resolvedOffsets);
        expect(Reflect.get(database, '_groupLocalContentDedupPolicy')).toBeNull();
        expect(database.getLastBulkAddTermsMetrics()).toMatchObject({
            dedupGroupLocalChunkCount: 0, dedupGroupLocalFallbackCount: 0, dedupPersistedHitCount: 2,
        });
    });

    test.each([false, true])('preserves empty-store caching across split source chunks (resolved references=%s)', async (useResolvedContentReferences) => {
        const {database, persist, run} = createDatabase();
        const {chunk, plan} = createChunk();
        const first = {
            ...chunk,
            useResolvedContentReferences,
            rowCount: 2,
            contentUniqueIndexList: chunk.contentUniqueIndexList.slice(0, 2),
            contentMetaList: chunk.contentMetaList.slice(0, 8),
        };
        const second = {
            ...chunk,
            useResolvedContentReferences,
            rowCount: 2,
            contentRowStart: 2,
            contentUniqueIndexList: chunk.contentUniqueIndexList.slice(2),
            contentMetaList: chunk.contentMetaList.slice(8),
        };
        const lookup = vi.spyOn(database, '_findTermEntryContentMetaHashPairIndex');
        await run(first);
        expect(plan.persistedLookupRequired).toBe(false);
        expect(getPolicy(database).getDiagnostics()).toMatchObject({global: true, journalEntries: 0});
        lookup.mockClear();
        await run(second);
        expect(plan.persistedLookupRequired).toBe(false);
        expect(lookup).not.toHaveBeenCalled();
        expect(persist).toHaveBeenCalledTimes(2);
        expect(plan.resolvedFlags).toEqual(new Uint8Array([1, 1]));
        expect(plan.resolvedOffsets).toEqual(new Float64Array([100, 200]));
    });

    test('falls back before repeated groups exceed the raw-byte budget and reuses all earlier content', async () => {
        const {database, persist, append, run} = createDatabase();
        const first = createChunk();
        const second = createChunk();
        const sourceBefore = new Uint8Array(first.chunk.contentBytesBuffer);
        const metadataBefore = new Uint32Array(first.chunk.contentMetaList);
        const native = vi.spyOn(Reflect.get(database, '_nativeCanonicalScanner'), 'scan');
        await run(first.chunk);
        expect(native).not.toHaveBeenCalled();
        expect(Reflect.get(database, '_termContentMetadataArena')).toBeNull();
        expect(getPolicy(database).getDiagnostics()).toMatchObject({
            global: false, rawBytes: 6, possibleDuplicateBytes: 0, journalEntries: 2,
        });
        await run(second.chunk);
        expect(persist).toHaveBeenCalledTimes(1);
        expect(append).toHaveBeenCalledTimes(2);
        expect(first.plan.resolvedOffsets).toEqual(new Float64Array([100, 200]));
        expect(second.plan.resolvedOffsets).toEqual(first.plan.resolvedOffsets);
        expect(first.plan.resolvedFlags).toEqual(new Uint8Array([1, 1]));
        expect(first.plan.resolvedLengths).toEqual(new Uint32Array([3, 3]));
        for (const {chunk, plan} of [first, second]) {
            expect([...chunk.contentUniqueIndexList].map((index) => plan.resolvedOffsets[index])).toEqual([100, 100, 200, 200]);
        }
        expect(first.chunk.contentBytesBuffer).toEqual(sourceBefore);
        expect(first.chunk.contentMetaList).toEqual(metadataBefore);
        expect(native).toHaveBeenCalled();
        expect(Reflect.get(database, '_termEntryContentMetaHashPairCount')).toBe(2);
        expect(Reflect.get(database, '_recentTermContentSourceBatchBytes')).toBe(0);
        expect(getPolicy(database).getDiagnostics()).toMatchObject({
            global: true, rawBytes: 6, possibleDuplicateBytes: 0, journalEntries: 0, bloomBytes: 0, lastRejection: 'duplicate-limit',
        });
        expect(database.getLastBulkAddTermsMetrics()).toMatchObject({
            dedupGroupLocalChunkCount: 0,
            dedupGroupLocalFallbackCount: 1,
            dedupGroupLocalUniqueCount: 0,
            dedupUniqueCount: 0,
            dedupPendingHitCount: 2,
            dedupPersistedHitCount: 2,
        });
    });

    test('uses global dedup when earlier metadata already exists', async () => {
        const {database, run} = createDatabase();
        const {chunk, plan} = createChunk();
        Reflect.get(database, '_cacheTermEntryContentMeta').call(database, null, 7, 3, 'raw-v6', 0, 10, 20);
        Reflect.set(database, '_readTermEntryContentBytesDetailed', async () => ({status: 'ok', bytes: new Uint8Array([1, 2, 3])}));
        const lookup = vi.spyOn(database, '_findMatchingPersistedTermEntryContentMetaBatch');
        await run(chunk);
        expect(lookup).toHaveBeenCalled();
        expect(plan.resolvedOffsets).toEqual(new Float64Array([7, 100]));
        expect(Reflect.get(database, '_termEntryContentMetaHashPairCount')).toBe(2);
        expect(Reflect.get(database, '_getTermEntryContentMetaByHashPair').call(database, 10, 20)?.offset).toBe(7);
        expect(database.getLastBulkAddTermsMetrics()?.dedupGroupLocalChunkCount).toBe(0);
    });

    test('preserves every exact collision candidate when seeding the global fallback', async () => {
        const {database, persist, run} = createDatabase();
        const first = createChunk();
        const second = createChunk();
        for (const {chunk} of [first, second]) {
            chunk.contentMetaList[10] = chunk.contentMetaList[14] = 10;
            chunk.contentMetaList[11] = chunk.contentMetaList[15] = 20;
        }
        await run(first.chunk);
        await run(second.chunk);
        expect(persist).toHaveBeenCalledTimes(1);
        expect(second.plan.resolvedOffsets).toEqual(new Float64Array([100, 200]));
        expect(Reflect.get(database, '_termEntryContentMetaCollisionsByHashPair').get('10:20')).toHaveLength(1);
        Reflect.get(database, '_fallbackGroupLocalContentDedup').call(database);
        expect(Reflect.get(database, '_termEntryContentMetaCollisionsByHashPair').get('10:20')).toHaveLength(1);
    });

    test.each([
        {failedEntry: 0, anotherOwnerDrains: false},
        {failedEntry: 1, anotherOwnerDrains: false},
        {failedEntry: 0, anotherOwnerDrains: true},
        {failedEntry: 1, anotherOwnerDrains: true},
    ])('recomputes lookup after seed entry $failedEntry fails (another owner drains=$anotherOwnerDrains)', async ({failedEntry, anotherOwnerDrains}) => {
        const {database, persist, run} = createDatabase();
        const first = createChunk();
        const second = createChunk();
        await run(first.chunk);
        const original = Reflect.get(database, '_setTermEntryContentMetaByHashPair');
        const failure = new Error('Injected journal seed failure');
        let entry = 0;
        const set = vi.fn(/** @type {DictionaryDatabase['_setTermEntryContentMetaByHashPair']} */ ((...args) => {
            if (entry++ === failedEntry) { throw failure; }
            return original.apply(database, args);
        }));
        Reflect.set(database, '_setTermEntryContentMetaByHashPair', set);
        await expect(run(second.chunk)).rejects.toBe(failure);
        expect(second.plan.persistedLookupRequired).toBeNull();
        expect(getPolicy(database).getDiagnostics()).toMatchObject({global: true, journalEntries: 2});
        if (anotherOwnerDrains) {
            await Reflect.get(database, '_withGroupLocalContentDedupOwner').call(database, async () => {
                Reflect.get(database, '_fallbackGroupLocalContentDedup').call(database);
            });
            expect(getPolicy(database).getDiagnostics().journalEntries).toBe(0);
            expect(second.plan.persistedLookupRequired).toBeNull();
        }
        await run(second.chunk);
        expect(persist).toHaveBeenCalledTimes(1);
        expect(second.plan.resolvedOffsets).toEqual(first.plan.resolvedOffsets);
        expect(second.plan.persistedLookupRequired).toBe(true);
    });

    test.each(['generic', 'no-dedup', 'namespace'])('seeds previous local content before a %s path', async (kind) => {
        const {database, run} = createDatabase();
        await run(createChunk().chunk);
        if (kind === 'namespace') {
            const second = createChunk();
            second.chunk.dictionary = 'Other source';
            await run(second.chunk);
            expect(second.plan.resolvedOffsets).toEqual(new Float64Array([100, 200]));
        } else {
            const body = vi.fn(async () => {
                expect(Reflect.get(database, '_termEntryContentMetaHashPairCount')).toBe(2);
                expect(getPolicy(database).getDiagnostics().global).toBe(true);
            });
            if (kind === 'generic') {
                Reflect.set(database, '_bulkAddTermsAfterGroupLocalFallback', body);
                await Reflect.get(database, '_bulkAddTerms').call(database, [], 0, 1);
            } else {
                Reflect.set(database, '_bulkAddArtifactTermsChunkWithoutContentDedupOwned', body);
                const chunk = createChunk().chunk;
                await Reflect.get(database, '_bulkAddArtifactTermsChunkWithoutContentDedup').call(database, {
                    ...chunk,
                    readingEqualsExpressionList: [false, false, false, false],
                    scoreList: [...chunk.scoreList],
                    sequenceList: [...chunk.sequenceList],
                });
            }
            expect(body).toHaveBeenCalledOnce();
        }
        expect(getPolicy(database).getDiagnostics()).toMatchObject({global: true, journalEntries: 0, bloomBytes: 0});
        const later = createChunk();
        await run(later.chunk);
        expect(database.getLastBulkAddTermsMetrics()?.dedupGroupLocalChunkCount).toBe(0);
        expect(later.plan.resolvedOffsets).toEqual(new Float64Array([100, 200]));
    });

    test('retains the complete pending range without global hash columns or a per-unique journal', async () => {
        const {database} = createDatabase();
        const {chunk} = createChunk();
        const resolved = await Reflect.get(database, '_resolveArtifactTermContentDedup').call(database, chunk, false, false, true);
        expect(resolved.pendingContentCount).toBe(2);
        expect(resolved.pendingPlanUniqueStart).toBe(0);
        expect(resolved.pendingPlanUniqueIndexes).toHaveLength(0);
        expect(resolved.pendingContentHash1s).toHaveLength(0);
        expect(resolved.pendingContentHash2s).toHaveLength(0);
        if (resolved.pendingContentSpans === null) { throw new Error('Expected canonical content spans'); }
        expect(resolved.pendingContentSpans.offsets).toEqual(new Uint32Array([0, 3]));
        expect(resolved.pendingContentSpans.lengths).toEqual(new Uint32Array([3, 3]));
        expect(Reflect.get(database, '_termContentMetadataArena')).toBeNull();
    });

    test.each(['content', 'records'])('restores plan publication after %s failure and permits a retry', async (stage) => {
        const {database, persist, append, run} = createDatabase();
        const {chunk, plan} = createChunk();
        const failure = new Error(`injected ${stage} failure`);
        if (stage === 'content') {
            persist.mockRejectedValueOnce(failure);
        } else {
            append.mockRejectedValueOnce(failure);
        }
        await expect(run(chunk)).rejects.toBe(failure);
        expect(plan.resolvedFlags).toEqual(new Uint8Array(2));
        expect(plan.resolvedOffsets).toEqual(new Float64Array(2));
        expect(plan.resolvedLengths).toEqual(new Uint32Array(2));
        expect(plan.resolvedDictNames).toBeNull();
        expect(plan.resolvedUniformDictName).toBeUndefined();
        expect(Reflect.get(database, '_termContentMetadataArena')).toBeNull();
        expect(getPolicy(database).getDiagnostics()).toMatchObject({rawBytes: 0, possibleDuplicateBytes: 0, journalEntries: 0, bloomBytes: 0});
        await run(chunk);
        expect(plan.resolvedFlags).toEqual(new Uint8Array([1, 1]));
    });

    test('retains canonical span validation before any content is persisted', async () => {
        const {database, persist, run} = createDatabase();
        const {chunk, plan} = createChunk();
        chunk.contentMetaList[9] = 1000;
        expect(Reflect.get(database, '_canUseGroupLocalContentDedup').call(database, chunk)).toBe(true);
        await expect(run(chunk)).rejects.toThrow('Artifact term content bytes are invalid at row 2');
        expect(persist).not.toHaveBeenCalled();
        expect(plan.resolvedFlags).toEqual(new Uint8Array(2));
        expect(Reflect.get(database, '_termContentMetadataArena')).toBeNull();
    });

    test.each([
        {offset: -1, length: 3, message: 'Invalid term content metadata offset'},
        {offset: Number.NaN, length: 3, message: 'Invalid term content metadata offset'},
        {offset: 100, length: 4, message: 'Invalid staged term content metadata length'},
    ])('rejects invalid persisted coordinates $offset/$length', async ({offset, length, message}) => {
        const {database, persist, append, run} = createDatabase();
        const {chunk, plan} = createChunk();
        persist.mockResolvedValueOnce({
            pendingOffsets: new Float64Array([offset, 200]),
            pendingLengths: new Uint32Array([length, 3]),
            pendingResolvedDictNames: 'raw-v6',
        });
        await expect(run(chunk)).rejects.toThrow(message);
        expect(append).not.toHaveBeenCalled();
        expect(plan.resolvedFlags).toEqual(new Uint8Array(2));
        expect(plan.resolvedOffsets).toEqual(new Float64Array(2));
        expect(plan.resolvedLengths).toEqual(new Uint32Array(2));
        expect(Reflect.get(database, '_termContentMetadataArena')).toBeNull();
    });

    test.each(['offsets', 'lengths', 'names'])('rejects an incomplete persisted %s column before publication', async (column) => {
        const {database, persist, append, run} = createDatabase();
        const {chunk, plan} = createChunk();
        persist.mockResolvedValueOnce({
            pendingOffsets: new Float64Array(column === 'offsets' ? [100] : [100, 200]),
            pendingLengths: new Uint32Array(column === 'lengths' ? [3] : [3, 3]),
            pendingResolvedDictNames: column === 'names' ? ['raw-v6'] : 'raw-v6',
        });
        await expect(run(chunk)).rejects.toThrow('Group-local term content persistence metadata count is invalid');
        expect(append).not.toHaveBeenCalled();
        expect(plan.resolvedFlags).toEqual(new Uint8Array(2));
        expect(plan.resolvedOffsets).toEqual(new Float64Array(2));
        expect(plan.resolvedLengths).toEqual(new Uint32Array(2));
        expect(Reflect.get(database, '_termContentMetadataArena')).toBeNull();
    });

    test('accepts deferred resolution columns and compact unique metadata', async () => {
        const {database, run} = createDatabase();
        const {chunk, plan} = createChunk();
        plan.resolutionDeferred = true;
        plan.resolvedFlags = new Uint8Array(0);
        plan.resolvedOffsets = new Float64Array(0);
        plan.resolvedLengths = new Uint32Array(0);
        chunk.contentMetaByUniqueIndex = true;
        chunk.contentMetaList = new Uint32Array([0, 3, 10, 20, 3, 3, 30, 40]);
        await run(chunk);
        expect(plan.resolutionDeferred).toBe(false);
        expect(plan.resolvedOffsets).toEqual(new Float64Array([100, 200]));
        expect(database.getLastBulkAddTermsMetrics()?.dedupGroupLocalChunkCount).toBe(1);
    });

    test.each([
        'split',
        'resumed',
        'codec',
        'canonical-order',
        'shared-index',
        'shared-resolution',
        'aliased-resolution',
        'aliased-scratch',
        'shared-scratch',
        'pending-global',
        'oversized',
    ])('retains the established path for %s groups', (kind) => {
        const {database} = createDatabase();
        const {chunk, plan} = createChunk();
        switch (kind) {
            case 'split': chunk.contentRowStart = 1; break;
            case 'resumed': plan.resolvedFlags[0] = 1; break;
            case 'codec': chunk.uniformContentDictName = 'raw-v2'; break;
            case 'canonical-order': plan.uniqueRowIndexes[1] = 3; break;
            case 'shared-index': {
                const shared = new Uint32Array(new SharedArrayBuffer(16));
                shared.set(chunk.contentUniqueIndexList);
                chunk.contentUniqueIndexList = shared;
                break;
            }
            case 'shared-resolution': plan.resolvedOffsets = new Float64Array(new SharedArrayBuffer(16)); break;
            case 'aliased-resolution': plan.resolvedOffsets = new Float64Array(chunk.contentMetaList.buffer, 0, 2); break;
            case 'aliased-scratch': plan.pendingSpanOffsetsScratch = chunk.contentMetaList; break;
            case 'shared-scratch': plan.pendingSpanLengthsScratch = new Uint32Array(new SharedArrayBuffer(8)); break;
            case 'pending-global': Reflect.set(database, '_termEntryContentMetaHashPairPendingCount', 1); break;
            case 'oversized': chunk.rowCount = 262145; break;
            default: throw new Error('Unknown fixture');
        }
        expect(Reflect.get(database, '_canUseGroupLocalContentDedup').call(database, chunk)).toBe(false);
    });

    test('accepts omitted contentMetaList on precompressed group-local chunks and reconstructs it on fallback', async () => {
        const [wasmBytes, dictBytes] = await Promise.all([
            readFile(new URL('../ext/lib/zstd.wasm', import.meta.url)),
            readFile(new URL('../ext/lib/zstd-dicts/jmdict.zdict', import.meta.url)),
        ]);
        await initializeTermContentZstd(
            {module: await WebAssembly.compile(wasmBytes), dictionary: new Uint8Array(dictBytes)},
            {prewarmWorkers: false},
        );
        const rawBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
        const wrappedBlock = compressWrappedTermContentZstd(rawBytes, null).bytes;
        const makePrecompressed = () => ({
            compressionDictName: null,
            blockBatches: [new Uint8Array(wrappedBlock)],
            blockBatchCounts: new Uint32Array([1]),
            blockCompressedLengths: new Uint32Array([wrappedBlock.byteLength]),
            blockUncompressedLengths: new Uint32Array([rawBytes.byteLength]),
            blockStartIndexes: new Uint32Array([0, 2]),
            uniqueLengths: new Uint32Array([3, 3]),
            uniqueHash1s: new Uint32Array([10, 30]),
            uniqueHash2s: new Uint32Array([20, 40]),
            uncompressedBytes: rawBytes.byteLength,
            compressedBytes: wrappedBlock.byteLength,
            packMs: 0,
            compressMs: 0,
            envelopeMs: 0,
        });

        // Fast path: omitted contentMetaList + precompressed block append + ownedValidatedOffsets.
        {
            const {database, persist, run} = createDatabase();
            const {chunk, plan} = createChunk();
            chunk.contentBytesBuffer = new Uint8Array(0);
            chunk.contentMetaList = new Uint32Array(0);
            chunk.contentMetaByUniqueIndex = true;
            chunk.precompressedTermContent = makePrecompressed();
            const precompressedOffsets = new Float64Array([500, 600]);
            Reflect.set(database, '_termContentZstdInitialized', true);
            Reflect.set(database, '_termContentBlockImportSession', {
                appendPrecompressedBlocks: vi.fn(async () => ({
                    contentOffsets: precompressedOffsets,
                    contentLengths: chunk.precompressedTermContent?.uniqueLengths,
                    contentDictName: 'raw-block-v3',
                    compressedBytes: wrappedBlock.byteLength,
                    uncompressedBytes: rawBytes.byteLength,
                    packMs: 0,
                    compressMs: 0,
                    envelopeMs: 0,
                    referenceMs: 0,
                    opfsAppendMs: 0,
                })),
            });
            await run(chunk);
            expect(persist).not.toHaveBeenCalled();
            expect(plan.resolvedOffsets).toEqual(precompressedOffsets);
            // A failed append clears plan slots. They must not alias the source lengths needed to retry.
            expect(plan.resolvedLengths).not.toBe(chunk.precompressedTermContent.uniqueLengths);
            const seed = vi.fn();
            getPolicy(database).fallback(seed);
            expect(seed.mock.calls).toEqual([
                [10, 20, 500, 3, 'raw-block-v3'],
                [30, 40, 600, 3, 'raw-block-v3'],
            ]);
        }

        // Fallback path: appendPrecompressedBlocks returns null -> decompress and reconstruct unique metadata.
        {
            const {database, persist, run} = createDatabase();
            const {chunk, plan} = createChunk();
            chunk.contentBytesBuffer = new Uint8Array(0);
            chunk.contentMetaList = new Uint32Array(0);
            chunk.contentMetaByUniqueIndex = true;
            chunk.precompressedTermContent = makePrecompressed();
            Reflect.set(database, '_termContentZstdInitialized', true);
            Reflect.set(database, '_termContentBlockImportSession', {
                appendPrecompressedBlocks: vi.fn(async () => null),
            });
            await run(chunk);
            expect(persist).toHaveBeenCalledTimes(1);
            expect(chunk.contentBytesBuffer).toEqual(rawBytes);
            expect(chunk.contentMetaList).toEqual(new Uint32Array([0, 3, 10, 20, 3, 3, 30, 40]));
            expect(chunk.contentMetaByUniqueIndex).toBe(true);
            expect(plan.resolvedOffsets).toEqual(new Float64Array([100, 200]));
        }

        // Guard: non-unique chunk with an empty contentMetaList must not silently reconstruct.
        {
            const {database} = createDatabase();
            const {chunk} = createChunk();
            chunk.contentBytesBuffer = new Uint8Array(0);
            chunk.contentMetaList = new Uint32Array(0);
            chunk.contentMetaByUniqueIndex = false;
            chunk.precompressedTermContent = makePrecompressed();
            expect(() => Reflect.get(database, '_materializePrecompressedTermContent').call(database, chunk))
                .toThrow('Precompressed term content fallback row metadata length mismatch');
        }
    });

    test('relaxes group-local dedup bounds for columnar precompressed chunks while keeping non-columnar strict', async () => {
        const makeColumnarChunk = (/** @type {boolean} */ columnarBlocks) => {
            const {chunk} = createChunk();
            // Build 40 unique 1-byte entries -> rawBytes = 40.
            // Second chunk repeats 10 of them (25% duplicate ratio: passes 1/3 for columnar, fails 1/50 default).
            const makeEntries = (/** @type {number[]} */ ids) => {
                const count = ids.length;
                const meta = new Uint32Array(count * 4);
                const uniqueIdx = new Uint32Array(count);
                for (let i = 0; i < count; ++i) {
                    const id = ids[i];
                    meta[i * 4] = i;
                    meta[i * 4 + 1] = 1;
                    meta[i * 4 + 2] = 1000 + id;
                    meta[i * 4 + 3] = 2000 + id;
                    uniqueIdx[i] = i;
                }
                return {
                    ...chunk,
                    rowCount: count,
                    contentBytesBuffer: new Uint8Array(count),
                    contentMetaList: meta,
                    contentUniqueIndexList: uniqueIdx,
                    contentDedupPlan: /** @type {ContentPlan} */ ({
                        uniqueCount: count,
                        sourceRowCount: count,
                        uniqueRowIndexes: uniqueIdx,
                        resolvedFlags: new Uint8Array(count),
                        resolvedOffsets: new Float64Array(count),
                        resolvedLengths: new Uint32Array(count),
                        resolvedDictNames: null,
                        pendingEpochs: null,
                        pendingIndexes: null,
                        nextEpoch: 1,
                        nextUnresolvedUniqueIndex: 0,
                        persistedLookupRequired: null,
                    }),
                    ...(columnarBlocks ?
                        {
                            precompressedTermContent: /** @type {ArtifactChunk['precompressedTermContent']} */ ({
                                columnarBlocks: true,
                                compressionDictName: null,
                                blockBatches: [new Uint8Array([1])],
                                blockBatchCounts: new Uint32Array([1]),
                                blockCompressedLengths: new Uint32Array([1]),
                                blockUncompressedLengths: new Uint32Array([count]),
                                blockStartIndexes: new Uint32Array([0, count]),
                                uniqueLengths: new Uint32Array(count).fill(1),
                                uniqueHash1s: new Uint32Array(ids.map((id) => 1000 + id)),
                                uniqueHash2s: new Uint32Array(ids.map((id) => 2000 + id)),
                                uncompressedBytes: count,
                                compressedBytes: 1,
                                packMs: 0,
                                compressMs: 0,
                                envelopeMs: 0,
                            }),
                        } :
                        {}),
                };
            };
            const first = makeEntries(Array.from({length: 40}, (_, i) => i));
            const second = makeEntries(Array.from({length: 40}, (_, i) => (i < 10 ? i : 100 + i)));
            return {first, second};
        };

        const columnar = createDatabase();
        let nextColumnarOffset = 1000;
        Reflect.set(columnar.database, '_termContentZstdInitialized', true);
        Reflect.set(columnar.database, '_termContentBlockImportSession', {
            appendPrecompressedBlocks: vi.fn(async (_dict, precompressed) => {
                const count = precompressed.uniqueLengths.length;
                const offsets = new Float64Array(count);
                for (let i = 0; i < count; ++i) {
                    offsets[i] = nextColumnarOffset;
                    nextColumnarOffset += 10;
                }
                return {
                    contentOffsets: offsets,
                    contentLengths: precompressed.uniqueLengths,
                    contentDictName: 'raw-block-v5',
                    compressedBytes: precompressed.compressedBytes,
                    uncompressedBytes: precompressed.uncompressedBytes,
                    packMs: 0,
                    compressMs: 0,
                };
            }),
        });
        const columnarChunks = makeColumnarChunk(true);
        await columnar.run(columnarChunks.first);
        await columnar.run(columnarChunks.second);
        expect(getPolicy(columnar.database).getDiagnostics().global).toBe(false);

        const nonColumnar = createDatabase();
        const nonColumnarChunks = makeColumnarChunk(false);
        await nonColumnar.run(nonColumnarChunks.first);
        await nonColumnar.run(nonColumnarChunks.second);
        expect(getPolicy(nonColumnar.database).getDiagnostics().global).toBe(true);
    });
});
