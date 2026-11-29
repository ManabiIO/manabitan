/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {describe, expect, test, vi} from 'vitest'
import {TermRecordOpfsStore} from '../ext/js/dictionary/term-record-opfs-store.js'
import {SyncImportIndexWriter} from '../ext/js/dictionary/term-record-import-index-writer.js'
import {WorkerImportIndexWriter} from '../ext/js/dictionary/term-record-import-index-worker-client.js'
import {encodePersistedTermLookupIndex} from '../ext/js/dictionary/term-lookup-index.js'

/** @returns {{store: TermRecordOpfsStore, state: ReturnType<TermRecordOpfsStore['_createShardState']>, chunk: Uint8Array, payload: Uint8Array}} */
function fixture() {
    const store = new TermRecordOpfsStore()
    const fileName = store._getShardSegmentFileName('Route ownership', 'raw', 0)
    const handle = /** @type {FileSystemFileHandle} */ ({})
    const state = store._createShardState(fileName, handle, 0, 'raw')
    const payload = encodePersistedTermLookupIndex([
        {expressionBytes: new TextEncoder().encode('猫'), readingBytes: null, sequence: 1},
    ])
    const fields = store._encodeArtifactRecordFields({rowCount: 1, scoreList: [1]}, [0], [8], 0)
    const chunk = store._createLookupIndexChunk(1, 1, 0, payload, fields)
    return {store, state, chunk, payload}
}

/**
 * @param {ReturnType<typeof fixture>} input
 * @returns {import('../ext/js/dictionary/term-record-opfs-store.js').ExactLookupCachedChunk}
 */
function record(input) {
    const {store, state, chunk, payload} = input
    store._recordExactLookupRouteChunk(state, 1, 1, chunk, payload, null)
    const retained = store._exactLookupRoute?.shards.get(state)?.chunks[0]
    if (typeof retained === 'undefined') { throw new Error('Missing retained route') }
    return retained
}

describe('exact route envelope ownership', () => {
    test('keeps independent bytes before writer selection, including a later source-hint change', () => {
        const input = fixture()
        input.store.setRawTermBankSourceBytes(128 * 1024 * 1024)
        const expected = new Uint8Array(input.chunk)
        const retained = record(input)
        expect(retained.bytes).not.toBe(input.chunk)
        input.store.setRawTermBankSourceBytes(2 * 1024 * 1024 * 1024)
        structuredClone(input.chunk, {transfer: [input.chunk.buffer]})
        expect(input.chunk.byteLength).toBe(0)
        expect(retained.bytes).toEqual(expected)
        expect(retained.header).toEqual(expected.subarray(0, 40))
    })

    test('keeps route bytes attached when the actual worker writer transfers its envelope', async () => {
        const input = fixture()
        const expected = new Uint8Array(input.chunk)
        const request = vi.fn(async (/** @type {number} */ _writerId, /** @type {string} */ _action, /** @type {Record<string, unknown>} */ params, /** @type {Transferable[]} */ transfer = []) => {
            structuredClone(params, {transfer})
        })
        const client = /** @type {ConstructorParameters<typeof WorkerImportIndexWriter>[0]} */ (/** @type {unknown} */ ({request}))
        const writer = new WorkerImportIndexWriter(client, 1)
        input.state.lookupIndexWritable = writer
        const retained = record(input)
        await writer.writeOwnedChunks([input.chunk])
        expect(request).toHaveBeenCalledOnce()
        expect(input.chunk.byteLength).toBe(0)
        expect(retained.bytes).toEqual(expected)
        await writer.close()
    })

    test('shares complete envelopes after synchronous writer selection and invalidates them on rollback', async () => {
        const input = fixture()
        const expected = new Uint8Array(input.chunk)
        /** @type {Uint8Array[]} */
        const writes = []
        const close = vi.fn()
        const writer = new SyncImportIndexWriter({
            write(bytes) { writes.push(new Uint8Array(bytes)); return bytes.byteLength },
            truncate() {},
            flush() {},
            close,
        })
        input.state.lookupIndexWritable = writer
        // The actual writer stays authoritative even if later source hints
        // would otherwise make an unopened shard eligible for a worker.
        input.store.setRawTermBankSourceBytes(2 * 1024 * 1024 * 1024)
        const retained = record(input)
        expect(retained.bytes).toBe(input.chunk)
        expect(retained.bytes?.byteOffset).toBe(0)
        expect(retained.bytes?.buffer.byteLength).toBe(expected.byteLength)
        await writer.writeChunks([input.chunk])
        expect(writes).toEqual([expected])
        expect(retained.bytes).toEqual(expected)
        input.store._shardStateByFileName.set(input.state.fileName, input.state)
        await input.store._abandonImportWritesForRollback()
        expect(input.store._exactLookupRoute).toBeNull()
        expect(input.state.lookupIndexWritable).toBeNull()
        expect(close).toHaveBeenCalledOnce()
        expect(input.chunk).toEqual(expected)
    })
})
