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

import {describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';

/** @typedef {Parameters<DictionaryDatabase['_bulkAddArtifactTermsChunkWithContentDedup']>[0]} ArtifactTermContentChunkFixture */
/** @typedef {NonNullable<ArtifactTermContentChunkFixture['contentDedupPlan']>} ArtifactTermContentDedupPlan */

/**
 * @param {number[]} [sourceValues]
 * @param {number} [hash1]
 * @param {number} [hash2]
 * @returns {{database: DictionaryDatabase, chunk: ArtifactTermContentChunkFixture, plan: ArtifactTermContentDedupPlan, appendRecords: ReturnType<typeof vi.fn>, releaseBorrowedContent: ReturnType<typeof vi.fn>, resolveContent: () => void, rejectContent: (error: Error) => void, resolveRecords: () => void, rejectRecords: (error: Error) => void, run: () => Promise<void>}}
 */
function createGroupLocalOverlapHarness(sourceValues = [1, 2, 3], hash1 = 10, hash2 = 20) {
    const database = new DictionaryDatabase();
    database.setImportOptimizationFlags({experimentalGroupLocalContentDedup: true, termContentStorageMode: 'raw-bytes'});
    Reflect.set(database, '_bulkImportTransactionOpen', true);
    Reflect.set(database, '_deferTermsVirtualTableSync', true);
    Reflect.set(database, '_termContentZstdInitialized', true);

    /** @type {() => void} */
    let resolveContent = () => {};
    /** @type {(error: Error) => void} */
    let rejectContent = () => {};
    const contentCompletion = new Promise((resolve, reject) => {
        resolveContent = () => {
            resolve({packMs: 1, compressMs: 2, envelopeMs: 3, referenceMs: 4, opfsAppendMs: 5});
        };
        rejectContent = reject;
    });
    /** @type {() => void} */
    let resolveRecords = () => {};
    /** @type {(error: Error) => void} */
    let rejectRecords = () => {};
    const recordCompletion = new Promise((resolve, reject) => {
        resolveRecords = () => {
            resolve({
                buildRecordsMs: 0,
                encodeMs: 0,
                appendWriteMs: 0,
                internMs: 0,
                packLengthsMs: 0,
                heapCopyMs: 0,
                recordFieldEncodeMs: 0,
                validationMs: 0,
                lookupIndexEncodeMs: 0,
            });
        };
        rejectRecords = reject;
    });
    const appendRecords = vi.fn(async () => await recordCompletion);
    Reflect.set(database, '_termRecordStore', {
        appendBatchFromArtifactChunkResolvedContent: appendRecords,
    });
    Reflect.set(database, '_termContentBlockImportSession', {
        tryBeginAppendSpans: vi.fn(() => ({
            initialSelection: true,
            sourceConsumed: Promise.resolve(),
            storage: Promise.resolve({
                contentOffsets: new Float64Array([100]),
                contentLengths: new Uint32Array([sourceValues.length]),
                contentDictName: 'raw-block-v2:jmdict',
            }),
            completion: contentCompletion.then((profile) => ({
                contentOffsets: new Float64Array([100]),
                contentLengths: new Uint32Array([sourceValues.length]),
                contentDictName: 'raw-block-v2:jmdict',
                ...profile,
            })),
        })),
    });

    const source = new Uint8Array(new SharedArrayBuffer(sourceValues.length));
    source.set(sourceValues);
    const releaseBorrowedContent = vi.fn();
    const plan = /** @type {ArtifactTermContentDedupPlan} */ ({
        uniqueCount: 1,
        sourceRowCount: 1,
        uniqueRowIndexes: new Uint32Array([0]),
        resolvedFlags: new Uint8Array(1),
        resolvedOffsets: new Float64Array(1),
        resolvedLengths: new Uint32Array(1),
        resolvedDictNames: null,
        pendingEpochs: new Uint32Array(1),
        pendingIndexes: new Uint32Array(1),
        nextEpoch: 1,
        nextUnresolvedUniqueIndex: 0,
        persistedLookupRequired: false,
    });
    const chunk = {
        dictionary: 'JMdict',
        rowCount: 1,
        dictionaryTotalRows: 1,
        contentRowStart: 0,
        useResolvedContentReferences: true,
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
        contentMetaList: new Uint32Array([0, sourceValues.length, hash1, hash2]),
        contentUniqueIndexList: new Uint32Array([0]),
        contentDedupPlan: plan,
        releaseBorrowedContent,
        contentDictNameList: null,
        uniformContentDictName: 'raw-v6',
        termRecordPreinternedPlan: null,
    };
    const bulkAdd = Reflect.get(database, '_bulkAddArtifactTermsChunkWithContentDedup').bind(database);
    return {
        database,
        chunk,
        plan,
        appendRecords,
        releaseBorrowedContent,
        resolveContent,
        rejectContent,
        resolveRecords,
        rejectRecords,
        run: async () => await bulkAdd(chunk),
    };
}


describe('group-local content source release and persistence ownership', () => {
    /** @returns {ReturnType<typeof createGroupLocalOverlapHarness>} */
    function admitted() {
        const h = createGroupLocalOverlapHarness();
        expect(Reflect.get(h.database, '_canUseGroupLocalContentDedup').call(h.database, h.chunk)).toBe(true);
        Reflect.set(h.database, '_nativeCanonicalScanner', {scan: () => { throw new Error('Unexpected global scan'); }});
        return h;
    }
    test('holds parser source through durable content and joins record completion', async () => {
        const h = admitted();
        let settled = false;
        const importing = h.run().finally(() => { settled = true; });
        await vi.waitFor(() => expect(h.appendRecords).toHaveBeenCalledOnce());
        expect(h.releaseBorrowedContent).not.toHaveBeenCalled();
        expect(Reflect.get(h.database, '_inFlightTermContentSourceBatches').size).toBe(0);
        expect(Reflect.get(h.database, '_termContentMetadataArena')).toBeNull();
        expect(h.plan.resolvedFlags).toEqual(new Uint8Array([1]));
        const policy = Reflect.get(h.database, '_groupLocalContentDedupPolicy');
        if (policy === null) { throw new Error('Expected an admitted group-local policy'); }
        expect(policy.getDiagnostics()).toMatchObject({journalEntries: 0, bloomBytes: 0});
        h.resolveContent();
        await vi.waitFor(() => expect(h.releaseBorrowedContent).toHaveBeenCalledOnce());
        expect(settled).toBe(false);
        expect(policy.getDiagnostics()).toMatchObject({journalEntries: 0, bloomBytes: 0});
        // The parser may reuse its slab as soon as the content lease ends.
        // The pending journal must already own all metadata it will publish.
        h.chunk.contentBytesBuffer?.fill(255);
        h.chunk.contentMetaList?.fill(0);
        h.resolveRecords();
        await importing;
        expect(h.releaseBorrowedContent).toHaveBeenCalledOnce();
        expect(h.database.getLastBulkAddTermsMetrics()).toMatchObject({dedupGroupLocalChunkCount: 1, dedupGroupLocalUniqueCount: 1});
        expect(policy.getDiagnostics()).toMatchObject({journalEntries: 1, rawBytes: 3});
        const seed = vi.fn();
        policy.fallback(seed);
        expect(seed).toHaveBeenCalledExactlyOnceWith(10, 20, 100, 3, 'raw-block-v2:jmdict');
    });
    test('joins both failures before source release and rolls back published plan', async () => {
        const h = admitted();
        let settled = false;
        const observed = h.run().then(() => null, (error) => error).finally(() => { settled = true; });
        await vi.waitFor(() => expect(h.appendRecords).toHaveBeenCalledOnce());
        const recordFailure = new Error('review record failure');
        h.rejectRecords(recordFailure);
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);
        expect(h.releaseBorrowedContent).not.toHaveBeenCalled();
        const contentFailure = new Error('review content failure');
        h.rejectContent(contentFailure);
        const error = await observed;
        expect(error).toBeInstanceOf(AggregateError);
        expect(error.errors).toEqual([contentFailure, recordFailure]);
        expect(h.releaseBorrowedContent).toHaveBeenCalledOnce();
        expect(h.plan.resolvedFlags).toEqual(new Uint8Array([0]));
        expect(h.plan.resolvedOffsets).toEqual(new Float64Array([0]));
        expect(h.plan.resolvedLengths).toEqual(new Uint32Array([0]));
        expect(h.plan.resolvedUniformDictName).toBeUndefined();
        const policy = Reflect.get(h.database, '_groupLocalContentDedupPolicy');
        if (policy === null) { throw new Error('Expected the failed reservation policy to remain available'); }
        expect(policy.getDiagnostics()).toMatchObject({journalEntries: 0, bloomBytes: 0});
        expect(Reflect.get(h.database, '_inFlightTermContentSourceBatches').size).toBe(0);
    });
    test('drains reserved content when record preparation throws before append', async () => {
        const h = admitted();
        const failure = new Error('review preparation failure');
        const prepare = vi.fn(() => { throw failure; });
        Reflect.set(h.database, '_createResolvedArtifactTermRecordChunk', prepare);
        let settled = false;
        const observed = h.run().then(() => null, (error) => error).finally(() => { settled = true; });
        await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
        expect(h.releaseBorrowedContent).not.toHaveBeenCalled();
        expect(settled).toBe(false);
        h.rejectContent(new Error('review delayed content failure'));
        expect(await observed).toBe(failure);
        expect(h.appendRecords).not.toHaveBeenCalled();
        expect(h.releaseBorrowedContent).toHaveBeenCalledOnce();
        expect(h.plan.resolvedFlags).toEqual(new Uint8Array([0]));
        expect(h.plan.resolvedOffsets).toEqual(new Float64Array([0]));
        expect(h.plan.resolvedLengths).toEqual(new Uint32Array([0]));
    });
});
