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
import {registerOwnedTermContent} from '../ext/js/dictionary/term-content-ownership.js';
import {peekBorrowedTermContent, registerBorrowedTermContent} from '../ext/js/dictionary/term-content-borrowed-lease.js';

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

/**
 * @param {DictionaryDatabase} database
 * @param {number} limit
 * @returns {TermContentGroupLocalBudget}
 */
function installBudget(database, limit) {
    const budget = new TermContentGroupLocalBudget(limit);
    Reflect.set(database, '_groupLocalTermContentBudget', budget);
    return budget;
}

/**
 * Copy an actual native group into a deliberately nonzero-offset shared view.
 * Production ordered-sink registration is covered by the native worker fixture;
 * these checks isolate the helper's exact-view and budget/claim composition.
 * @param {string[]} definitions
 * @returns {Promise<{chunk: Chunk, source: Uint8Array, release: import('vitest').Mock<() => void>, revoke: () => void}>}
 */
async function leasedNativeChunk(definitions) {
    const chunk = await nativeChunk(definitions, false);
    const original = chunk.contentBytesBuffer;
    if (!(original instanceof Uint8Array)) { throw new Error('Expected native content source'); }
    const source = new Uint8Array(new SharedArrayBuffer(original.length + 32), 17, original.length);
    source.set(original);
    const release = vi.fn(() => { revoke(); });
    const revoke = registerBorrowedTermContent(source, release);
    chunk.contentBytesBuffer = source;
    chunk.releaseBorrowedContent = release;
    return {chunk, source, release, revoke};
}

describe('bounded group-local admission with an active parser lease', () => {
    test('accepts the exact shared subview once without releasing parser memory', async () => {
        const {chunk, source, release, revoke} = await leasedNativeChunk(['first', 'second', 'first']);
        try {
            const expected = snapshotRows(chunk);
            expect(source.byteOffset).toBe(17);
            expect(source.byteLength).toBeLessThan(source.buffer.byteLength);
            expect(chunk.contentBytesBaseOffset).toBe(0);
            const admitted = takeGroupLocalTermContent(chunk);
            expect(admitted?.pendingContentSpans?.buffer).toBe(source);
            expect(admitted?.pendingContentCount).toBe(2);
            expect(snapshotRows(chunk)).toEqual(expected);
            expect(peekBorrowedTermContent(source, release)).toBe(false);
            expect(takeGroupLocalTermContent(chunk)).toBeNull();
            expect(release).not.toHaveBeenCalled();
        } finally { revoke(); }
    });

    test.each(['view-alias', 'callback-alias', 'revoked'])('rejects a %s without claiming or resolving its source', async (kind) => {
        const {chunk, source, release, revoke} = await leasedNativeChunk(['first', 'second']);
        try {
            if (kind === 'view-alias') { chunk.contentBytesBuffer = source.subarray(0); }
            if (kind === 'callback-alias') {
                chunk.releaseBorrowedContent = () => { release(); };
            }
            if (kind === 'revoked') { revoke(); }
            expect(takeGroupLocalTermContent(chunk)).toBeNull();
            expect(chunk.contentDedupPlan?.resolutionDeferred).toBe(true);
            expect(chunk.contentDedupPlan?.nextUnresolvedUniqueIndex).toBe(0);
            expect(peekBorrowedTermContent(source, release)).toBe(kind !== 'revoked');
            expect(release).not.toHaveBeenCalled();
        } finally { revoke(); }
    });

    test('keeps the private lease and plan available when the prospective budget declines', async () => {
        const {chunk, source, release, revoke} = await leasedNativeChunk(['first', 'second']);
        try {
            expect(takeGroupLocalTermContent(chunk, () => false)).toBeNull();
            expect(peekBorrowedTermContent(source, release)).toBe(true);
            expect(chunk.contentDedupPlan?.resolutionDeferred).toBe(true);
            expect(takeGroupLocalTermContent(chunk)?.pendingContentCount).toBe(2);
            expect(release).not.toHaveBeenCalled();
        } finally { revoke(); }
    });

    test('rechecks the lease after a synchronous admission callback consumes it', async () => {
        const {chunk, source, release, revoke} = await leasedNativeChunk(['first']);
        try {
            expect(takeGroupLocalTermContent(chunk, () => {
                release();
                return true;
            })).toBeNull();
            expect(peekBorrowedTermContent(source, release)).toBe(false);
            expect(chunk.contentDedupPlan?.resolutionDeferred).toBe(true);
            expect(chunk.contentDedupPlan?.nextUnresolvedUniqueIndex).toBe(0);
            expect(release).toHaveBeenCalledOnce();
        } finally { revoke(); }
    });

    test.each(['base-offset', 'row-window', 'source-row-count'])('keeps the existing %s shape guard for leased sources', async (kind) => {
        const {chunk, source, release, revoke} = await leasedNativeChunk(['first', 'second']);
        try {
            if (kind === 'base-offset') { chunk.contentBytesBaseOffset = 1; }
            if (kind === 'row-window') { chunk.contentRowStart = 1; }
            if (kind === 'source-row-count') { /** @type {Plan} */ (chunk.contentDedupPlan).sourceRowCount = chunk.rowCount + 1; }
            const admit = vi.fn(() => true);
            expect(takeGroupLocalTermContent(chunk, admit)).toBeNull();
            expect(admit).not.toHaveBeenCalled();
            expect(peekBorrowedTermContent(source, release)).toBe(true);
            expect(chunk.contentDedupPlan?.resolutionDeferred).toBe(true);
        } finally { revoke(); }
    });

    test('validates native span bounds before claiming a live leased source', async () => {
        const {chunk, source, release, revoke} = await leasedNativeChunk(['first', 'second']);
        try {
            /** @type {Uint32Array} */ (chunk.contentMetaList)[1] = 0xffffffff;
            expect(() => takeGroupLocalTermContent(chunk)).toThrow('source buffer');
            expect(peekBorrowedTermContent(source, release)).toBe(true);
            expect(chunk.contentDedupPlan?.resolutionDeferred).toBe(true);
            expect(release).not.toHaveBeenCalled();
        } finally { revoke(); }
    });

    test('copies deferred metadata before content completion releases a borrowed source', async () => {
        const {database, append, records, stored, persist, resolveGlobal} = harness();
        const budget = installBudget(database, 0);
        const {chunk, source, release, revoke} = await leasedNativeChunk(['repeated', 'distinct', 'repeated']);
        const plan = /** @type {Plan} */ (chunk.contentDedupPlan);
        const expected = snapshotRows(chunk);
        const content = deferred();
        const record = deferred();
        const originalPersist = persist.getMockImplementation();
        const originalAppend = append.getMockImplementation();
        if (typeof originalPersist === 'undefined' || typeof originalAppend === 'undefined') {
            throw new Error('Missing storage test implementation');
        }
        vi.mocked(database._tryBeginPersistArtifactTermContent).mockImplementationOnce((dictionary, spans) => ({
            initialSelection: false,
            storage: originalPersist(dictionary, [], null, RAW_TERM_CONTENT_TOKEN_DICT_NAME, spans).then((result) => {
                if (
                    !(result.pendingOffsets instanceof Float64Array) ||
                    !(result.pendingLengths instanceof Uint32Array) ||
                    typeof result.pendingResolvedDictNames !== 'string'
                ) { throw new Error('Expected typed reservation columns'); }
                return {
                    pendingOffsets: result.pendingOffsets,
                    pendingLengths: result.pendingLengths,
                    pendingResolvedDictNames: result.pendingResolvedDictNames,
                };
            }),
            completion: content.promise.then(() => ({packMs: 0, compressMs: 0, envelopeMs: 0, referenceMs: 0, opfsAppendMs: 0, initialSelectionSavingsMiss: false})),
        }));
        append.mockImplementationOnce(async (...args) => {
            await record.promise;
            return await originalAppend(...args);
        });
        let settled = false;
        const run = database._bulkAddArtifactTermsChunkWithContentDedup(chunk);
        void run.finally(() => { settled = true; }).catch(() => {});
        try {
            for (let i = 0; i < 20 && append.mock.calls.length === 0; ++i) { await Promise.resolve(); }
            expect(append).toHaveBeenCalledOnce();
            expect(release).not.toHaveBeenCalled();
            expect(budget.pages).toHaveLength(0);
            content.resolve();
            for (let i = 0; i < 20 && release.mock.calls.length === 0; ++i) { await Promise.resolve(); }
            expect(release).toHaveBeenCalledOnce();
            expect(settled).toBe(false);
            source.fill(0);
            /** @type {Uint32Array} */ (chunk.contentMetaList).fill(0);
            /** @type {Uint32Array} */ (plan.uniqueSignatures).fill(0);
            record.resolve();
            await run;
            expect(records.map(({bytes}) => bytes)).toEqual(expected);
            expect(budget.pages).toHaveLength(1);
            expect(release).toHaveBeenCalledOnce();
            await database._bulkAddArtifactTermsChunkWithContentDedup(await nativeChunk(['repeated']));
            expect(resolveGlobal).toHaveBeenCalledOnce();
            expect(records[3].bytes).toEqual(expected[0]);
            expect(records[3].offset).toBe(records[0].offset);
            expect(stored.size).toBe(2);
        } finally {
            content.resolve();
            record.resolve();
            await run.catch(() => {});
            revoke();
        }
    });

    test.each(['content', 'record'])('joins both writes and publishes no borrowed page after %s failure', async (failure) => {
        const {database, append} = harness();
        const budget = installBudget(database, 0);
        const {chunk, release, revoke} = await leasedNativeChunk(['first', 'second', 'first']);
        const content = deferred();
        const record = deferred();
        vi.mocked(database._tryBeginPersistArtifactTermContent).mockReturnValue({
            initialSelection: false,
            storage: Promise.resolve({pendingOffsets: Float64Array.of(100, 200), pendingLengths: Uint32Array.of(20, 20), pendingResolvedDictNames: 'raw-block-v2'}),
            completion: content.promise.then(() => ({packMs: 0, compressMs: 0, envelopeMs: 0, referenceMs: 0, opfsAppendMs: 0, initialSelectionSavingsMiss: false})),
        });
        append.mockImplementation(async () => {
            await record.promise;
            return {buildRecordsMs: 0, encodeMs: 0, appendWriteMs: 0, validationMs: 0, recordFieldEncodeMs: 0, lookupIndexEncodeMs: 0};
        });
        let settled = false;
        const run = database._bulkAddArtifactTermsChunkWithContentDedup(chunk);
        const checked = expect(run).rejects.toThrow('injected leased ' + failure + ' failure');
        void run.finally(() => { settled = true; }).catch(() => {});
        try {
            for (let i = 0; i < 20 && append.mock.calls.length === 0; ++i) { await Promise.resolve(); }
            expect(append).toHaveBeenCalledOnce();
            expect(release).not.toHaveBeenCalled();
            if (failure === 'content') { content.reject(new Error('injected leased content failure')); } else {
                record.reject(new Error('injected leased record failure'));
            }
            for (let i = 0; i < 10; ++i) { await Promise.resolve(); }
            expect(settled).toBe(false);
            expect(release).toHaveBeenCalledTimes(failure === 'content' ? 1 : 0);
            expect(budget.pages).toHaveLength(0);
            if (failure === 'content') {
                record.resolve();
            } else {
                content.resolve();
            }
            await checked;
            expect(release).toHaveBeenCalledOnce();
            expect(budget.pages).toHaveLength(0);
            expect(budget.potentialDuplicateBytes).toBe(0);
            expect([...(chunk.contentDedupPlan?.resolvedFlags ?? [])]).toEqual([0, 0]);
            expect(Reflect.get(database, '_inFlightTermContentSourceBatches').size).toBe(0);
        } finally {
            content.resolve();
            record.resolve();
            await run.catch(() => {});
            revoke();
        }
    });
});
