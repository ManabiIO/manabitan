/*
 * Copyright (C) 2026  Yomitan Authors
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
import {afterEach, beforeAll, describe, expect, test, vi} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {
    copyWasmBackedColumnChunk,
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {RAW_TERM_CONTENT_TOKEN_DICT_NAME} from '../ext/js/dictionary/raw-term-content.js';
import {takeGroupLocalTermContent} from '../ext/js/dictionary/term-content-group-local.js';
import {TermContentGroupLocalBudget} from '../ext/js/dictionary/term-content-group-local-budget.js';
import {registerOwnedTermContent, takeOwnedTermContent} from '../ext/js/dictionary/term-content-ownership.js';
import {snapshotTermBankExperiments} from '../ext/js/dictionary/term-bank-experiments.js';

/** @typedef {import('../ext/js/dictionary/dictionary-database.js').ArtifactTermRecordChunk} Chunk */
/** @typedef {NonNullable<Chunk['contentDedupPlan']>} Plan */
/** @typedef {import('../ext/js/dictionary/term-record-opfs-store.js').TermRecordOpfsStore} RecordStore */

const encoder = new TextEncoder();

beforeAll(async () => {
    setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))));
});
afterEach(() => { vi.restoreAllMocks(); });

/**
 * Use the actual native parser and transport snapshot, with repeated and
 * distinct definitions, instead of manufacturing the parser's dedup IDs.
 * @param {string[]} definitions
 * @param {boolean} [owned]
 * @returns {Promise<Chunk>}
 */
async function nativeChunk(definitions, owned = true) {
    const rows = definitions.map((definition, index) => [
        'word-' + index, '', 'noun', 'v1', index, [definition], index + 1, 'common',
    ]);
    /** @type {ReturnType<typeof copyWasmBackedColumnChunk>[]} */
    const chunks = [];
    await parseTermBankWithWasmColumnChunks(
        [encoder.encode(JSON.stringify(rows)), encoder.encode('[]')],
        3,
        (chunk) => { chunks.push(copyWasmBackedColumnChunk(chunk)); },
        64,
        {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            singleChunk: true,
            compactContentMetadata: true,
            prepareLookupIndexes: false,
            validateGlossaryTypes: true,
        },
    );
    expect(chunks).toHaveLength(1);
    const chunk = {
        ...chunks[0],
        dictionary: 'Group-local test',
        contentDictNameList: null,
        uniformContentDictName: RAW_TERM_CONTENT_TOKEN_DICT_NAME,
    };
    if (owned) { expect(registerOwnedTermContent(chunk.contentBytesBuffer)).toBe(true); }
    return chunk;
}

/**
 * @param {Chunk} chunk
 * @returns {Uint8Array[]}
 */
function snapshotRows(chunk) {
    const source = chunk.contentBytesBuffer;
    const metadata = chunk.contentMetaList;
    const ids = chunk.contentUniqueIndexList;
    if (!(source instanceof Uint8Array) || !(metadata instanceof Uint32Array) || !(ids instanceof Uint32Array)) {
        throw new Error('Expected native content columns');
    }
    return Array.from({length: chunk.rowCount}, (_, row) => {
        const index = (chunk.contentMetaByUniqueIndex === true ? ids[row] : row) * 4;
        const offset = metadata[index] + (chunk.contentBytesBaseOffset ?? 0);
        return source.slice(offset, offset + metadata[index + 1]);
    });
}

/** @returns {{promise: Promise<void>, resolve: () => void, reject: (error: Error) => void}} */
function deferred() {
    let resolve = () => {};
    let reject = (/** @type {Error} */ _error) => {};
    /** @type {Promise<void>} */
    const promise = new Promise((onResolve, onReject) => {
        resolve = () => { onResolve(void 0); };
        reject = onReject;
    });
    return {promise, resolve, reject};
}

/**
 * Stub the storage transport only. Native group identity, source admission,
 * content-plan publication, record references and failure rollback stay real.
 * @returns {{database: DictionaryDatabase, stored: Map<number, Uint8Array>, records: Array<{offset: number, bytes: Uint8Array}>, persist: import('vitest').MockInstance<DictionaryDatabase['_persistArtifactTermContent']>, append: import('vitest').MockInstance<RecordStore['appendBatchFromArtifactChunkResolvedContent']>, resolveGlobal: import('vitest').MockInstance<DictionaryDatabase['_resolveArtifactTermContentDedup']>, stage: import('vitest').MockInstance<DictionaryDatabase['_stageArtifactTermContentMetadata']>, publish: import('vitest').MockInstance<DictionaryDatabase['_publishArtifactTermContentMetadata']>, recordFailure: {value: Error|null}}}
 */
function harness() {
    const database = new DictionaryDatabase();
    database.setImportOptimizationFlags({
        termContentStorageMode: 'raw-bytes',
        experimentalGroupLocalContentDedup: true,
    });
    Reflect.set(database, '_bulkImportTransactionOpen', true);
    Reflect.set(database, '_deferTermsVirtualTableSync', true);
    const recordStore = /** @type {import('../ext/js/dictionary/term-record-opfs-store.js').TermRecordOpfsStore} */ (Reflect.get(database, '_termRecordStore'));
    vi.spyOn(recordStore, 'prepareArtifactChunkLookupIndexes').mockReturnValue(null);
    vi.spyOn(database, '_tryBeginPersistArtifactTermContent').mockReturnValue(null);
    /** @type {Map<number, Uint8Array>} */
    const stored = new Map();
    /** @type {Array<{offset: number, bytes: Uint8Array}>} */
    const records = [];
    vi.spyOn(database, '_readTermEntryContentBytesDetailed').mockImplementation(async (offset, length) => {
        const bytes = stored.get(offset);
        if (typeof bytes === 'undefined' || bytes.byteLength !== length) {
            throw new Error('Missing exact persisted test content');
        }
        return {status: 'ok', bytes};
    });
    let nextOffset = 100;
    const persist = vi.spyOn(database, '_persistArtifactTermContent').mockImplementation(async (_dictionary, _bytes, _names, _uniform, spans) => {
        if (spans === null || typeof spans === 'undefined') { throw new Error('Expected native content spans'); }
        const offsets = new Float64Array(spans.offsets.length);
        for (let i = 0; i < offsets.length; ++i) {
            offsets[i] = nextOffset;
            stored.set(nextOffset, spans.buffer.slice(spans.offsets[i], spans.offsets[i] + spans.lengths[i]));
            nextOffset += spans.lengths[i];
        }
        return {
            pendingOffsets: offsets,
            pendingLengths: Uint32Array.from(spans.lengths),
            pendingResolvedDictNames: RAW_TERM_CONTENT_TOKEN_DICT_NAME,
            blockProfile: null,
        };
    });
    const recordFailure = {value: /** @type {Error|null} */ (null)};
    const append = vi.spyOn(recordStore, 'appendBatchFromArtifactChunkResolvedContent').mockImplementation(async (chunk) => {
        if (recordFailure.value !== null) { throw recordFailure.value; }
        const refs = chunk.resolvedContentReferences;
        if (typeof refs === 'undefined') { throw new Error('Expected ordinary resolved content references'); }
        for (let row = 0; row < chunk.rowCount; ++row) {
            const id = refs.uniqueIndexList[row];
            const offset = refs.offsets[id];
            const bytes = stored.get(offset);
            if (typeof bytes === 'undefined' || bytes.byteLength !== refs.lengths[id]) {
                throw new Error('Record does not resolve to its exact saved content');
            }
            records.push({offset, bytes});
        }
        return {buildRecordsMs: 0, encodeMs: 0, appendWriteMs: 0, validationMs: 0, recordFieldEncodeMs: 0, lookupIndexEncodeMs: 0};
    });
    return {
        database,
        stored,
        records,
        persist,
        append,
        recordFailure,
        resolveGlobal: vi.spyOn(database, '_resolveArtifactTermContentDedup'),
        stage: vi.spyOn(database, '_stageArtifactTermContentMetadata'),
        publish: vi.spyOn(database, '_publishArtifactTermContentMetadata'),
    };
}

describe('opt-in exact group-local term content', () => {
    test('preserves every native row while keeping duplicates within each group', async () => {
        const {database, records, stored, resolveGlobal, stage, publish} = harness();
        const first = await nativeChunk(['shared', 'shared', 'first distinct']);
        const expectedFirst = snapshotRows(first);
        await database._bulkAddArtifactTermsChunkWithContentDedup(first);
        const second = await nativeChunk(['shared', 'second distinct', 'shared']);
        const expectedSecond = snapshotRows(second);
        await database._bulkAddArtifactTermsChunkWithContentDedup(second);
        expect(records.map(({bytes}) => bytes)).toEqual([...expectedFirst, ...expectedSecond]);
        expect(stored.size).toBe(4);
        expect(records[0].offset).toBe(records[1].offset);
        expect(records[3].offset).toBe(records[5].offset);
        expect(records[0].offset).not.toBe(records[3].offset);
        expect(resolveGlobal).not.toHaveBeenCalled();
        expect(stage).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        expect(Reflect.get(database, '_termEntryContentMetaHashPairCount')).toBe(0);
        expect(database.getLastBulkAddTermsMetrics()).toMatchObject({
            dedupGroupLocalChunkCount: 1,
            dedupGroupLocalRowCount: 3,
            dedupPendingHitCount: 1,
            dedupPersistedHitCount: 0,
            dedupUniqueCount: 2,
        });
    });

    test('preserves compact unique-index metadata emitted for repeated native groups', async () => {
        const {database, records, stored, resolveGlobal} = harness();
        const chunk = await nativeChunk(['first', 'first', 'second', 'first', 'second', 'first']);
        expect(chunk.contentMetaByUniqueIndex).toBe(true);
        expect(chunk.contentMetaList).toHaveLength(8);
        const expected = snapshotRows(chunk);
        await database._bulkAddArtifactTermsChunkWithContentDedup(chunk);
        expect(records.map(({bytes}) => bytes)).toEqual(expected);
        expect(stored.size).toBe(2);
        expect(records[0].offset).toBe(records[5].offset);
        expect(records[2].offset).toBe(records[4].offset);
        expect(records[0].offset).not.toBe(records[2].offset);
        expect(resolveGlobal).not.toHaveBeenCalled();
    });

    test('never coalesces distinct native identities when every hash collides', async () => {
        const {database, records} = harness();
        const chunk = await nativeChunk(['first', 'second', 'first']);
        const expected = snapshotRows(chunk);
        const metadata = /** @type {Uint32Array} */ (chunk.contentMetaList);
        for (let i = 0; i < metadata.length; i += 4) {
            metadata[i + 2] = 7;
            metadata[i + 3] = 11;
        }
        await database._bulkAddArtifactTermsChunkWithContentDedup(chunk);
        expect(records.map(({bytes}) => bytes)).toEqual(expected);
        expect(records[0].offset).not.toBe(records[1].offset);
        expect(records[0].offset).toBe(records[2].offset);
    });

    test('foreign, partial and previously admitted plans keep the ordinary resolver', async () => {
        const foreign = await nativeChunk(['first', 'first'], false);
        expect(takeGroupLocalTermContent(foreign)).toBeNull();
        expect(foreign.contentDedupPlan?.resolutionDeferred).toBe(true);
        const partial = await nativeChunk(['first', 'second']);
        partial.contentRowStart = 1;
        expect(takeGroupLocalTermContent(partial)).toBeNull();
        expect(takeOwnedTermContent(/** @type {Uint8Array} */ (partial.contentBytesBuffer))).toBe(true);
        const admitted = await nativeChunk(['first', 'second']);
        expect(takeGroupLocalTermContent(admitted)?.pendingContentCount).toBe(2);
        expect(takeGroupLocalTermContent(admitted)).toBeNull();
    });

    test.each(['row-id', 'canonical-order', 'span', 'duplicate-metadata'])('rejects invalid owned %s metadata before persistence', async (kind) => {
        const {database, persist, append} = harness();
        const chunk = await nativeChunk(['first', 'second', 'first']);
        const metadata = /** @type {Uint32Array} */ (chunk.contentMetaList);
        const plan = /** @type {Plan} */ (chunk.contentDedupPlan);
        const ids = /** @type {Uint32Array} */ (chunk.contentUniqueIndexList);
        if (kind === 'row-id') { ids[2] = 0xffffffff; }
        if (kind === 'canonical-order') { /** @type {Uint32Array} */ (plan.uniqueRowIndexes)[1] = 0; }
        if (kind === 'span') { metadata[1] = 0xffffffff; }
        if (kind === 'duplicate-metadata') { metadata[8] = metadata[4]; }
        await expect(database._bulkAddArtifactTermsChunkWithContentDedup(chunk)).rejects.toThrow(/Group-local/);
        expect(persist).not.toHaveBeenCalled();
        expect(append).not.toHaveBeenCalled();
    });

    test('restores every resolved native identity after record persistence fails', async () => {
        const {database, recordFailure} = harness();
        const chunk = await nativeChunk(['first', 'second', 'first']);
        const plan = /** @type {Plan} */ (chunk.contentDedupPlan);
        recordFailure.value = new Error('injected record failure');
        await expect(database._bulkAddArtifactTermsChunkWithContentDedup(chunk)).rejects.toThrow('injected record failure');
        expect([...plan.resolvedFlags]).toEqual([0, 0]);
        expect([...plan.resolvedOffsets]).toEqual([0, 0]);
        expect([...plan.resolvedLengths]).toEqual([0, 0]);
        expect(plan.nextUnresolvedUniqueIndex).toBe(0);
        expect(plan.resolvedUniformDictName).toBeUndefined();
        expect(Reflect.get(database, '_termEntryContentMetaHashPairCount')).toBe(0);
    });

    test('joins an outstanding record append before reporting an early content failure', async () => {
        const {database, append} = harness();
        const chunk = await nativeChunk(['first', 'second', 'first']);
        const plan = /** @type {Plan} */ (chunk.contentDedupPlan);
        const content = deferred();
        const record = deferred();
        const spans = {pendingOffsets: Float64Array.of(100, 200), pendingLengths: Uint32Array.of(20, 20), pendingResolvedDictNames: 'raw-block-v2'};
        vi.mocked(database._tryBeginPersistArtifactTermContent).mockReturnValue({
            initialSelection: false,
            storage: Promise.resolve(spans),
            completion: content.promise.then(() => ({packMs: 0, compressMs: 0, envelopeMs: 0, referenceMs: 0, opfsAppendMs: 0, initialSelectionSavingsMiss: false})),
        });
        append.mockImplementation(async () => {
            await record.promise;
            return {buildRecordsMs: 0, encodeMs: 0, appendWriteMs: 0, validationMs: 0, recordFieldEncodeMs: 0, lookupIndexEncodeMs: 0};
        });
        let settled = false;
        const run = database._bulkAddArtifactTermsChunkWithContentDedup(chunk);
        const checked = expect(run).rejects.toThrow('injected content failure');
        void run.finally(() => { settled = true; }).catch(() => {});
        for (let i = 0; i < 10 && append.mock.calls.length === 0; ++i) { await Promise.resolve(); }
        expect(append).toHaveBeenCalledOnce();
        content.reject(new Error('injected content failure'));
        await Promise.resolve();
        expect(settled).toBe(false);
        record.resolve();
        await checked;
        expect([...plan.resolvedFlags]).toEqual([0, 0]);
        expect(Reflect.get(database, '_inFlightTermContentSourceBatches').size).toBe(0);
    });

    test('defaults on for importer snapshots and resets manual database options', () => {
        expect(snapshotTermBankExperiments().experimentalGroupLocalContentDedup).toBe(true);
        expect(snapshotTermBankExperiments({experimentalGroupLocalContentDedup: false}).experimentalGroupLocalContentDedup).toBe(false);
        const {database} = harness();
        expect(Reflect.get(database, '_experimentalGroupLocalContentDedup')).toBe(true);
        database.setImportOptimizationFlags({termContentStorageMode: 'raw-bytes'});
        expect(Reflect.get(database, '_experimentalGroupLocalContentDedup')).toBe(false);
    });
});

/**
 * @param {DictionaryDatabase} database
 * @param {number} limit
 * @param {number} [columnLimit]
 * @returns {TermContentGroupLocalBudget}
 */
function installBudget(database, limit, columnLimit) {
    const budget = new TermContentGroupLocalBudget(limit, columnLimit);
    Reflect.set(database, '_groupLocalTermContentBudget', budget);
    return budget;
}

/** @param {Chunk} chunk */
function collideHashes(chunk) {
    const metadata = /** @type {Uint32Array} */ (chunk.contentMetaList);
    for (let i = 0; i < metadata.length; i += 4) {
        metadata[i + 2] = 7;
        metadata[i + 3] = 11;
    }
}

describe('bounded group-local import policy', () => {

    test.each([Number.NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid deferred-column byte budget %s', (limit) => {
        expect(() => new TermContentGroupLocalBudget(0, limit)).toThrow('deferred column byte budget');
    });

    test('admits the exact column boundary and seeds before the next group would exceed it', async () => {
        const {database, records, stored, resolveGlobal} = harness();
        const budget = installBudget(database, 1000000, 64);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['first']));
        expect(budget.deferredColumnBytes).toBe(32);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['second']));
        expect(budget.deferredColumnBytes).toBe(64);
        expect(budget.pages).toHaveLength(2);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['first']));
        expect(database.getLastBulkAddTermsMetrics()).toMatchObject({
            dedupGroupLocalChunkCount: 0,
            dedupGroupLocalFallbackCount: 1,
            dedupGroupLocalBudgetExceededCount: 0,
            dedupGroupLocalMetadataBudgetExceededCount: 1,
            dedupGroupLocalFallbackSeedCount: 2,
        });
        expect(resolveGlobal).toHaveBeenCalledOnce();
        expect(records[2].offset).toBe(records[0].offset);
        expect(stored.size).toBe(2);
        expect(budget.active).toBe(false);
        expect(budget.pages).toHaveLength(0);
        expect(budget.deferredColumnBytes).toBe(0);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['second']));
        expect(resolveGlobal).toHaveBeenCalledTimes(2);
        expect(records[3].offset).toBe(records[1].offset);
    });

    test.each([0, 31])('column cap %s rejects before claiming or mutating a native group', async (limit) => {
        const {database} = harness();
        const budget = installBudget(database, 1000000, limit);
        const next = await nativeChunk(['value']);
        expect(takeGroupLocalTermContent(next, (candidate) => (
            budget.prepare(next, /** @type {NonNullable<typeof candidate.pendingContentSpans>} */ (candidate.pendingContentSpans).lengths) !== null
        ))).toBeNull();
        expect(budget.lastRejectionReason).toBe('metadata-budget');
        expect(budget.deferredColumnBytes).toBe(0);
        expect(budget.pages).toHaveLength(0);
        expect(next.contentDedupPlan?.resolutionDeferred).toBe(true);
        expect(next.contentDedupPlan?.nextUnresolvedUniqueIndex).toBe(0);
        expect(takeOwnedTermContent(/** @type {Uint8Array} */ (next.contentBytesBuffer))).toBe(true);
    });

    test('ordinary import cache cleanup resets the retained-column capacity', async () => {
        const {database} = harness();
        const budget = installBudget(database, 1000000, 32);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['first']));
        expect(budget.deferredColumnBytes).toBe(32);
        database._clearTermEntryContentMetaCaches();
        expect(budget.deferredColumnBytes).toBe(0);
        expect(budget.pages).toHaveLength(0);
        expect(budget.active).toBe(true);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['second']));
        expect(database.getLastBulkAddTermsMetrics()?.dedupGroupLocalChunkCount).toBe(1);
        expect(budget.deferredColumnBytes).toBe(32);
    });
    test.each([Number.NaN, Infinity, -Infinity, -1, 1.5])('rejects invalid prospective byte budget %s', (limit) => {
        expect(() => new TermContentGroupLocalBudget(limit)).toThrow('duplicate byte budget');
    });

    test('rejects replayed and overlapping reservations before the raw budget can be reused', async () => {
        const budget = new TermContentGroupLocalBudget(1000000);
        const first = await nativeChunk(['first']);
        const second = await nativeChunk(['second']);
        const firstDedup = takeGroupLocalTermContent(first);
        const secondDedup = takeGroupLocalTermContent(second);
        if (firstDedup === null || secondDedup === null || firstDedup.pendingContentSpans === null || secondDedup.pendingContentSpans === null) {
            throw new Error('Expected two owned native candidates');
        }
        const firstReservation = budget.prepare(first, firstDedup.pendingContentSpans.lengths);
        const secondReservation = budget.prepare(second, secondDedup.pendingContentSpans.lengths);
        if (firstReservation === null || secondReservation === null) { throw new Error('Expected independent prospective decisions'); }
        for (const candidate of [firstDedup, secondDedup]) {
            candidate.contentDedupPlan.resolvedFlags.fill(1);
            candidate.contentDedupPlan.resolvedOffsets.fill(100);
            candidate.contentDedupPlan.resolvedLengths.set(/** @type {NonNullable<typeof candidate.pendingContentSpans>} */ (candidate.pendingContentSpans).lengths);
            candidate.contentDedupPlan.resolvedUniformDictName = RAW_TERM_CONTENT_TOKEN_DICT_NAME;
        }
        budget.publish(firstReservation, firstDedup.contentDedupPlan);
        expect(() => budget.publish(firstReservation, firstDedup.contentDedupPlan)).toThrow('active import');
        expect(() => budget.publish(secondReservation, secondDedup.contentDedupPlan)).toThrow('active import');
        expect(budget.pages).toHaveLength(1);
        expect(budget.potentialDuplicateBytes).toBe(0);
    });

    test.each(['rows', 'metadata-free-artifact'])('restores earlier local references before generic %s deduplication', async (route) => {
        const {database, stored, records} = harness();
        const budget = installBudget(database, 0);
        const first = await nativeChunk(['repeated']);
        const bytes = snapshotRows(first)[0];
        const metadata = /** @type {Uint32Array} */ (first.contentMetaList);
        const hash1 = metadata[2];
        const hash2 = metadata[3];
        await database._bulkAddArtifactTermsChunkWithContentDedup(first);
        Reflect.set(database, '_termContentZstdInitialized', true);
        vi.spyOn(database, '_requireDb').mockReturnValue(/** @type {ReturnType<DictionaryDatabase['_requireDb']>} */ ({}));
        const insert = vi.spyOn(database, '_insertResolvedImportTermEntries').mockImplementation(async (_rows, offsets, lengths) => {
            expect(offsets).toEqual([records[0].offset]);
            expect(lengths).toEqual([bytes.byteLength]);
            return {termRecordAppendMs: 0, termRecordEncodeMs: 0, termRecordWriteMs: 0, termsVtabInsertMs: 0};
        });
        if (route === 'rows') {
            await database.bulkAdd('terms', [{
                dictionary: first.dictionary,
                expression: 'word-0',
                reading: '',
                definitionTags: 'noun',
                rules: 'v1',
                score: 0,
                glossary: ['repeated'],
                sequence: 1,
                termTags: 'common',
                termEntryContentBytes: bytes,
                termEntryContentHash1: hash1,
                termEntryContentHash2: hash2,
                termEntryContentDictName: RAW_TERM_CONTENT_TOKEN_DICT_NAME,
            }], 0, 1);
        } else {
            const next = await nativeChunk(['repeated']);
            await database.bulkAddArtifactTermsChunk(/** @type {Chunk} */ (/** @type {unknown} */ ({
                ...next,
                contentBytesBuffer: void 0,
                contentMetaList: void 0,
                contentHash1List: void 0,
                contentHash2List: void 0,
                contentBytesList: [bytes],
            })));
        }
        expect(insert).toHaveBeenCalledOnce();
        expect(stored.size).toBe(1);
        expect(budget.active).toBe(false);
        expect(budget.pages).toHaveLength(0);
    });

    test('charges full duplicate lengths, then restores earlier references before the exceeding group', async () => {
        const {database, records, stored, resolveGlobal} = harness();
        const first = await nativeChunk(['repeated']);
        const length = snapshotRows(first)[0].byteLength;
        const budget = installBudget(database, length);
        await database._bulkAddArtifactTermsChunkWithContentDedup(first);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        expect(budget.potentialDuplicateBytes).toBe(length);
        expect(budget.pages).toHaveLength(2);
        expect(stored.size).toBe(2);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        expect(database.getLastBulkAddTermsMetrics()).toMatchObject({
            dedupGroupLocalChunkCount: 0,
            dedupGroupLocalFallbackCount: 1,
            dedupGroupLocalBudgetExceededCount: 1,
            dedupGroupLocalFallbackSeedCount: 2,
        });
        expect(budget.active).toBe(false);
        expect(budget.pages).toHaveLength(0);
        expect(records[2].offset).toBe(records[0].offset);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        expect(stored.size).toBe(2);
        expect(resolveGlobal).toHaveBeenCalledTimes(2);
        expect(records[3].offset).toBe(records[0].offset);
    });

    test('preserves every same-hash and same-signature seed until exact bytes identify a match', async () => {
        const {database, records, stored} = harness();
        installBudget(database, 0);
        const a = 'a'.repeat(128);
        const b = 'a'.repeat(16) + 'b' + 'a'.repeat(111);
        const c = 'a'.repeat(16) + 'c' + 'a'.repeat(111);
        const first = await nativeChunk([a, b]);
        collideHashes(first);
        const signatures = /** @type {Uint32Array} */ (first.contentDedupPlan?.uniqueSignatures);
        expect(signatures.slice(0, 3)).toEqual(signatures.slice(3, 6));
        const expectedFirst = snapshotRows(first);
        await database._bulkAddArtifactTermsChunkWithContentDedup(first);
        for (const definition of [b, c, a]) {
            const next = await nativeChunk([definition]);
            collideHashes(next);
            const expected = snapshotRows(next)[0];
            await database._bulkAddArtifactTermsChunkWithContentDedup(next);
            expect(records.at(-1)?.bytes).toEqual(expected);
        }
        expect(records[0].bytes).toEqual(expectedFirst[0]);
        expect(records[1].bytes).toEqual(expectedFirst[1]);
        expect(records[2].offset).toBe(records[1].offset);
        expect(records[3].offset).not.toBe(records[0].offset);
        expect(records[3].offset).not.toBe(records[1].offset);
        expect(records[4].offset).toBe(records[0].offset);
        expect(stored.size).toBe(3);
    });

    test('budget rejection leaves the native plan and one-time ownership witness untouched', async () => {
        const {database} = harness();
        const budget = installBudget(database, 0);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        const next = await nativeChunk(['repeated']);
        expect(takeGroupLocalTermContent(next, (candidate) => (
            budget.prepare(next, /** @type {NonNullable<typeof candidate.pendingContentSpans>} */ (candidate.pendingContentSpans).lengths) !== null
        ))).toBeNull();
        expect(next.contentDedupPlan?.resolutionDeferred).toBe(true);
        expect(next.contentDedupPlan?.nextUnresolvedUniqueIndex).toBe(0);
        expect(takeOwnedTermContent(/** @type {Uint8Array} */ (next.contentBytesBuffer))).toBe(true);
    });

    test.each(['foreign', 'flag-off'])('seeds earlier local groups before an ordinary %s group', async (kind) => {
        const {database, records, stored, resolveGlobal} = harness();
        const budget = installBudget(database, 1000000);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        if (kind === 'flag-off') {
            database.setImportOptimizationFlags({termContentStorageMode: 'raw-bytes'});
        }
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated'], kind !== 'foreign'));
        expect(resolveGlobal).toHaveBeenCalledOnce();
        expect(records[1].offset).toBe(records[0].offset);
        expect(stored.size).toBe(1);
        expect(budget.active).toBe(false);
        expect(budget.pages).toHaveLength(0);
    });

    test('does not start an empty filter when the switch is enabled after ordinary groups', async () => {
        const {database, resolveGlobal, stored} = harness();
        database.setImportOptimizationFlags({termContentStorageMode: 'raw-bytes'});
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        database.setImportOptimizationFlags({termContentStorageMode: 'raw-bytes', experimentalGroupLocalContentDedup: true});
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        expect(resolveGlobal).toHaveBeenCalledTimes(2);
        expect(stored.size).toBe(1);
        expect(database.getLastBulkAddTermsMetrics()?.dedupGroupLocalChunkCount).toBe(0);
    });

    test('retains copied hash/signature columns independently of released parser metadata', async () => {
        const {database, records, stored} = harness();
        installBudget(database, 0);
        const first = await nativeChunk(['repeated']);
        const firstPlan = /** @type {Plan} */ (first.contentDedupPlan);
        await database._bulkAddArtifactTermsChunkWithContentDedup(first);
        /** @type {Uint32Array} */ (first.contentMetaList).fill(0);
        /** @type {Uint32Array} */ (firstPlan.uniqueSignatures).fill(0);
        /** @type {Uint8Array} */ (first.contentBytesBuffer).fill(0);
        first.contentDedupPlan?.resolvedOffsets.fill(999999);
        first.contentDedupPlan?.resolvedLengths.fill(999999);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        expect(records[1].offset).toBe(records[0].offset);
        expect(stored.size).toBe(1);
    });

    test('does not commit a successful write into a reset import generation', async () => {
        const {database, persist} = harness();
        const budget = installBudget(database, 1000000);
        const write = deferred();
        const original = persist.getMockImplementation();
        if (typeof original === 'undefined') { throw new Error('Missing storage test implementation'); }
        persist.mockImplementationOnce(async (...args) => {
            await write.promise;
            return await original(...args);
        });
        const chunk = await nativeChunk(['value']);
        const run = database._bulkAddArtifactTermsChunkWithContentDedup(chunk);
        const checked = expect(run).rejects.toThrow('active import');
        for (let i = 0; i < 10 && persist.mock.calls.length === 0; ++i) { await Promise.resolve(); }
        expect(persist).toHaveBeenCalledOnce();
        budget.reset();
        write.resolve();
        await checked;
        expect(budget.pages).toHaveLength(0);
        expect(budget.potentialDuplicateBytes).toBe(0);
        expect([...(chunk.contentDedupPlan?.resolvedFlags ?? [])]).toEqual([0]);
    });

    test('retains a failed seed journal and rejects reuse until ordinary cache cleanup', async () => {
        const {database} = harness();
        const budget = installBudget(database, 0);
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        const seed = vi.spyOn(database, '_setTermEntryContentMetaByHashPair').mockImplementationOnce(() => {
            throw new Error('injected seed failure');
        });
        await expect(database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']))).rejects.toThrow('injected seed failure');
        expect(budget.pages).toHaveLength(1);
        await expect(database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['different']))).rejects.toThrow('injected seed failure');
        expect(seed).toHaveBeenCalledOnce();
        database._clearTermEntryContentMetaCaches();
        expect(budget.pages).toHaveLength(0);
        expect(budget.active).toBe(true);
        expect(() => budget.throwIfFailed()).not.toThrow();
    });

    test('failed content or record writes publish no filter bits or deferred references', async () => {
        const {database, recordFailure} = harness();
        const budget = installBudget(database, 0);
        recordFailure.value = new Error('record failed');
        await expect(database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']))).rejects.toThrow('record failed');
        expect(budget.pages).toHaveLength(0);
        expect(budget.potentialDuplicateBytes).toBe(0);
        recordFailure.value = null;
        await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
        expect(database.getLastBulkAddTermsMetrics()?.dedupGroupLocalChunkCount).toBe(1);
    });
});
