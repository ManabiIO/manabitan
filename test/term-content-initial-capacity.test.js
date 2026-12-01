/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {beforeAll, describe, expect, test, vi} from 'vitest'
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js'
import {NativeCanonicalScanner} from '../ext/js/dictionary/term-content-canonical-scan.js'
import {TermContentMetadataArena} from '../ext/js/dictionary/term-content-metadata-arena.js'

/** @type {WebAssembly.Module} */
let module
beforeAll(async () => {
    module = await WebAssembly.compile(new Uint8Array(await readFile(new URL('../ext/lib/term-content-canonical-scan-v1.wasm', import.meta.url))))
})

/**
 * @param {DictionaryDatabase} db
 * @param {string} name
 * @param {...unknown} args
 * @returns {import('core').SafeAny}
 */
function call(db, name, ...args) {
    return Reflect.get(db, name).apply(db, args)
}

/**
 * @param {DictionaryDatabase} db
 * @returns {TermContentMetadataArena}
 */
function getArena(db) {
    const arena = Reflect.get(db, '_termContentMetadataArena')
    if (!(arena instanceof TermContentMetadataArena)) { throw new Error('Expected allocated metadata') }
    return arena
}

const columnNames = /** @type {const} */ ([
    '_termEntryContentMetaHashPairTable',
    '_termEntryContentMetaHash1Table',
    '_termEntryContentMetaHash2Table',
    '_termEntryContentMetaStateTable',
    '_termEntryContentMetaLengthTable',
    '_termEntryContentMetaSignaturePresentTable',
    '_termEntryContentMetaSignature1Table',
    '_termEntryContentMetaSignature2Table',
    '_termEntryContentMetaSignature3Table',
    '_termEntryContentMetaIdTable',
    '_termEntryContentMetaOffsetTable',
    '_termEntryContentMetaDictNameIdTable',
    '_termEntryContentMetaRecentSourceBatchIdTable',
    '_termEntryContentMetaRecentSourceOffsetTable',
])

/**
 * Produce different pairs with one identical mixed hash/probe chain.
 * @param {number} index
 * @returns {[number, number]}
 */
function collisionPair(index) {
    return [(0x81234567 ^ Math.imul(index, 0x9e3779b1)) >>> 0, index]
}

/** @returns {{db: DictionaryDatabase, staged: {indexes: Int32Array, active: boolean}}} */
function createHighIds() {
    const db = new DictionaryDatabase()
    call(db, '_resizeTermContentMetadataArena', 369292, 1048576)
    Reflect.set(db, '_termEntryContentMetaDenseCount', 393213)
    for (let i = 0; i < 2; ++i) {
        call(db, '_setTermEntryContentMetaByHashPair', ...collisionPair(i), {
            id: 100 + i,
            offset: 200 + i,
            length: 4,
            dictName: 'raw',
            signature1: 10 + i,
            signature2: 20 + i,
            signature3: 30 + i,
        })
    }
    const [hash1, hash2] = collisionPair(2)
    const staged = call(db, '_stageArtifactTermContentMetadata', [hash1], [hash2], [Uint8Array.of(1, 2, 3, 4)], null)
    expect(staged.indexes[0]).toBe(393215)
    expect(Reflect.get(db, '_termEntryContentMetaDenseCount')).toBe(393216)
    return {db, staged}
}

describe('bounded initial metadata reserve', () => {
    test.each([
        [17, 32],
        [131072, 131072],
        [131073, 196608],
        [196608, 196608],
        [196609, 262144],
        [320541, 393216],
        [369292, 393216],
        [393216, 393216],
        [393217, 524288],
        [524288, 524288],
    ])('fits initial request %i without exceeding capacity %i', (required, expected) => {
        const db = new DictionaryDatabase()
        call(db, '_resizeTermContentMetadataArena', required, 16)
        const arena = getArena(db)
        expect(arena.state.length).toBe(expected)
        expect(arena.state.length).toBeGreaterThanOrEqual(required)
        expect(arena.slots.length).toBe(16)
        expect(expected & arena.slotIndexMask).toBe(expected)
        expect((expected & arena.slotIndexMask) - 1).toBe(expected - 1)
        expect(() => arena.memory.grow(1)).toThrow(RangeError)
    })

    test('keeps inherited capacity after a small first allocation or a slot-only replacement', () => {
        const db = new DictionaryDatabase()
        call(db, '_resizeTermContentMetadataArena', 16, 16)
        call(db, '_resizeTermContentMetadataArena', 369292, 1048576)
        expect(getArena(db).state.length).toBe(524288)

        const trimmed = new DictionaryDatabase()
        call(trimmed, '_resizeTermContentMetadataArena', 369292, 1048576)
        const old = getArena(trimmed)
        call(trimmed, '_resizeTermContentMetadataArena', 100, 2097152)
        expect(getArena(trimmed).state.length).toBe(393216)
        expect(getArena(trimmed).slotIndexMask).toBe(524287)
        expect(old.memory.buffer.byteLength).toBeGreaterThan(0)
        call(trimmed, '_resizeTermContentMetadataArena', 100, 2097152, true)
        expect(getArena(trimmed).state.length).toBe(393216)
    })

    test('returns to ordinary power-of-two growth without losing high IDs, tags, pending entries or rollback reuse', () => {
        const {db, staged} = createHighIds()
        const old = getArena(db)
        const oldSlots = new Uint32Array(old.slots)
        const before = columnNames.slice(1).map((name) => Reflect.get(db, name).slice(393213, 393216))
        call(db, '_ensureTermEntryContentMetaDenseCapacity', 393217)
        const next = getArena(db)
        expect(next.state.length).toBe(524288)
        expect(next.slots.length).toBe(old.slots.length)
        expect(old.slotIndexMask).toBe(524287)
        expect(next.slotIndexMask).toBe(1048575)
        expect(old.slots).toEqual(oldSlots)
        for (const [i, name] of columnNames.slice(1).entries()) {
            expect(Reflect.get(db, name).subarray(393213, 393216)).toEqual(before[i])
        }
        for (let i = 0; i < 2; ++i) {
            expect(call(db, '_getTermEntryContentMetaByHashPair', ...collisionPair(i))).toMatchObject({
                id: 100 + i, offset: 200 + i, tableIndex: 393213 + i,
            })
        }
        expect(call(db, '_getTermEntryContentMetaByHashPair', ...collisionPair(2))).toBeUndefined()
        const indexes = []
        for (const word of next.slots) {
            if (word === 0) { continue }
            const encoded = word & next.slotIndexMask
            const index = encoded - 1
            const hash = call(db, '_getTermEntryContentMetaHashPairHash', next.hash1[index], next.hash2[index])
            expect(word & ~next.slotIndexMask).toBe(hash & ~next.slotIndexMask)
            indexes.push(index)
        }
        expect(indexes.sort((a, b) => a - b)).toEqual([393213, 393214, 393215])
        call(db, '_rollbackStagedArtifactTermContentMetadata', staged)
        const [hash1, hash2] = collisionPair(3)
        const reused = call(db, '_stageArtifactTermContentMetadata', [hash1], [hash2], [Uint8Array.of(5, 6, 7, 8)], null)
        expect(reused.indexes[0]).toBe(393215)
        expect(Reflect.get(db, '_termEntryContentMetaDenseCount')).toBe(393216)
        expect(getArena(db).state.length).toBe(524288)
        call(db, '_rollbackStagedArtifactTermContentMetadata', reused)
        expect(call(db, '_getTermEntryContentMetaByHashPair', ...collisionPair(0))).toMatchObject({id: 100})
    })

    test.each(['memory', 'copy', 'rehash'])('keeps the old trimmed generation coherent when %s fails during growth', (mode) => {
        const {db, staged} = createHighIds()
        const old = getArena(db)
        const columns = columnNames.map((name) => Reflect.get(db, name))
        const failure = new Error('injected trimmed growth failure')
        const fault = mode === 'memory' ?
            vi.spyOn(WebAssembly, 'Memory').mockImplementationOnce(function failAllocation() { throw failure }) :
            (
                mode === 'copy' ?
                    vi.spyOn(TermContentMetadataArena.prototype, 'copyFrom').mockImplementationOnce(() => { throw failure }) :
                    vi.spyOn(db, '_getTermEntryContentMetaHashPairHash').mockImplementationOnce(() => { throw failure })
            )
        try {
            expect(() => call(db, '_ensureTermEntryContentMetaDenseCapacity', 393217)).toThrow(failure)
        } finally { fault.mockRestore() }
        expect(getArena(db)).toBe(old)
        for (const [i, name] of columnNames.entries()) { expect(Reflect.get(db, name)).toBe(columns[i]) }
        expect(Reflect.get(db, '_termEntryContentMetaDenseCount')).toBe(393216)
        expect(Reflect.get(db, '_termEntryContentMetaHashPairPendingCount')).toBe(1)
        expect(call(db, '_getTermEntryContentMetaByHashPair', ...collisionPair(0))).toMatchObject({id: 100, tableIndex: 393213})
        expect(call(db, '_getTermEntryContentMetaByHashPair', ...collisionPair(2))).toBeUndefined()
        call(db, '_ensureTermEntryContentMetaDenseCapacity', 393217)
        expect(getArena(db).state.length).toBe(524288)
        call(db, '_rollbackStagedArtifactTermContentMetadata', staged)
        expect(Reflect.get(db, '_termEntryContentMetaHashPairPendingCount')).toBe(0)
        expect(Reflect.get(db, '_termEntryContentMetaFreeIndexes')).toEqual([393215])
    })

    test.each([false, true])('retains exact native and JavaScript reservation semantics with a trimmed first estimate, native=%s', async (native) => {
        const db = new DictionaryDatabase()
        const scanner = new NativeCanonicalScanner({loadModule: async () => {
            if (!native) { throw new Error('JavaScript oracle') }
            return module
        }})
        Reflect.set(db, '_nativeCanonicalScanner', scanner)
        const ids = Uint32Array.of(0, 1, 2)
        const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12)
        const metadata = new Uint32Array(12)
        for (let i = 0; i < 3; ++i) { metadata.set([i * 4, 4, ...collisionPair(i)], i * 4) }
        const plan = {
            uniqueCount: 3,
            sourceRowCount: 3,
            uniqueRowIndexes: new Uint32Array(ids),
            uniqueSignatures: new Uint32Array(9),
            resolvedFlags: new Uint8Array(3),
            resolvedOffsets: new Float64Array(3),
            resolvedLengths: new Uint32Array(3),
            resolvedDictNames: new Array(3),
            pendingEpochs: new Uint32Array(3),
            pendingIndexes: new Uint32Array(3),
            nextEpoch: 1,
            persistedLookupRequired: true,
        }
        const result = await call(db, '_resolveArtifactTermContentDedup', {
            rowCount: 3,
            dictionaryTotalRows: 369292,
            contentRowStart: 0,
            contentBytesList: [],
            contentHash1List: [],
            contentHash2List: [],
            contentBytesBuffer: bytes,
            contentBytesBaseOffset: 0,
            contentMetaList: metadata,
            contentUniqueIndexList: ids,
            contentDedupPlan: plan,
            contentDictNameList: null,
            uniformContentDictName: 'raw',
            useResolvedContentReferences: true,
        }, true)
        expect(getArena(db).state.length).toBe(393216)
        expect(getArena(db).slots.length).toBe(1048576)
        expect(result.pendingContentCount).toBe(3)
        expect(scanner.stats.calls).toBe(native ? 1 : 0)
        expect(Reflect.get(db, '_termEntryContentMetaHashPairPendingCount')).toBe(3)
        for (let i = 0; i < 3; ++i) { expect(call(db, '_getTermEntryContentMetaByHashPair', ...collisionPair(i))).toBeUndefined() }
        call(db, '_rollbackStagedArtifactTermContentMetadata', result.stagedContentMetadata)
        expect(Reflect.get(db, '_termEntryContentMetaHashPairPendingCount')).toBe(0)
        expect(getArena(db).slots.every((word) => word === 0)).toBe(true)
    })
})
