/* SPDX-License-Identifier: GPL-3.0-or-later */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {describe, expect, test, vi} from 'vitest'
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js'
import {GroupLocalContentDedupPolicy} from '../ext/js/dictionary/group-local-content-dedup-policy.js'
import {isTrustedWorkerContentDedupPlan} from '../ext/js/dictionary/term-bank-wasm-parser.js'
import {TermContentOpfsStore} from '../ext/js/dictionary/term-content-opfs-store.js'
import {initializeTermContentPlanResolution} from '../ext/js/dictionary/term-content-plan-resolution.js'

const encoder = new TextEncoder()

describe('Wave 8 WASM and pipeline invariants', () => {
    test('wasm_zero zeroes valid ranges, accepts zero-length, and rejects invalid bounds', async () => {
        const bytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url))
        const module = await WebAssembly.compile(bytes)
        const {exports} = await WebAssembly.instantiate(module)
        const memory = /** @type {WebAssembly.Memory} */ (exports.memory)
        const wasmResetHeap = /** @type {() => void} */ (exports.wasm_reset_heap)
        const wasmAlloc = /** @type {(size: number) => number} */ (exports.wasm_alloc)
        const wasmZero = /** @type {(ptr: number, len: number) => number} */ (exports.wasm_zero)

        wasmResetHeap()
        const ptr = wasmAlloc(4096)
        expect(ptr).toBeGreaterThan(0)
        const view = new Uint8Array(memory.buffer, ptr, 4096)
        view.fill(0xa5)

        expect(wasmZero(ptr, 4096)).toBe(1)
        expect(view.every((v) => v === 0)).toBe(true)

        // Zero-length is a safe no-op even on pointer 0.
        expect(wasmZero(0, 0)).toBe(1)

        // Below heap base / null pointer rejected.
        expect(wasmZero(0, 16)).toBe(0)
        expect(wasmZero(8, 16)).toBe(0)

        // Past memory size and uint32 wraparound rejected.
        const memBytes = memory.buffer.byteLength
        expect(wasmZero(memBytes - 8, 16)).toBe(0)
        expect(wasmZero(0xfffffff0, 32)).toBe(0)
    })

    test('non-empty rules MBR6 fast path matches reference token-binary encoding', async () => {
        const bytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url))
        const module = await WebAssembly.compile(bytes)
        const parser = await import('../ext/js/dictionary/term-bank-wasm-parser.js')
        parser.setTermBankWasmModule(module)

        const banks = [
            JSON.stringify([
                ['行く', 'いく', 'v5r', 'v5r', 100, ['to go', 'to proceed'], 1, ''],
                ['高い', 'たかい', 'adj-i', 'adj-i', 90, ['high', 'expensive'], 2, ''],
                ['走る', 'はしる', 'v5r', '', 80, ['to run'], 3, ''],
            ]),
        ]
        /** @type {ReturnType<typeof parser.copyWasmBackedColumnChunk>[]} */
        const fused = []
        await parser.parseTermBankWithWasmColumnChunks(banks.map((b) => encoder.encode(b)), 3, (chunk) => {
            fused.push(parser.copyWasmBackedColumnChunk(chunk))
        }, 2, {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            emitTermByteLists: false,
            validateGlossaryTypes: true,
            singleChunk: true,
        })
        /** @type {ReturnType<typeof parser.copyWasmBackedColumnChunk>[]} */
        const baseline = []
        await parser.parseTermBankWithWasmColumnChunks(banks.map((b) => encoder.encode(b)), 3, (chunk) => {
            baseline.push(parser.copyWasmBackedColumnChunk(chunk))
        }, 2, {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            emitTermByteLists: false,
            validateGlossaryTypes: true,
            singleChunk: true,
            experimentalSkipFusedParse: true,
        })
        expect(fused[0].contentBytesBuffer).toStrictEqual(baseline[0].contentBytesBuffer)
        expect(fused[0].contentMetaList).toStrictEqual(baseline[0].contentMetaList)
    })

    test('mediaHintLateDuplicate keeps sparse fast path and sets bit 2 without bit 1 when clean', async () => {
        const bytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url))
        const module = await WebAssembly.compile(bytes)
        const parser = await import('../ext/js/dictionary/term-bank-wasm-parser.js')
        parser.setTermBankWasmModule(module)

        const imgGloss = [{type: 'image', path: 'a.png'}]
        const cleanBanks = [
            JSON.stringify([
                ['a', '', '', '', 1, imgGloss, 1, ''],
                ['b', '', '', '', 1, ['plain'], 2, ''],
                ['c', '', '', '', 1, imgGloss, 1, ''],
            ]),
        ]
        /** @type {ReturnType<typeof parser.copyWasmBackedColumnChunk>[]} */
        const cleanChunks = []
        await parser.parseTermBankWithWasmColumnChunks(cleanBanks.map((b) => encoder.encode(b)), 3, (chunk) => {
            cleanChunks.push(parser.copyWasmBackedColumnChunk(chunk))
        }, 2, {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            emitTermByteLists: false,
            mediaHintFastScan: true,
            validateGlossaryTypes: true,
            singleChunk: true,
        })
        expect(cleanChunks[0].mediaRows.map(({index}) => index)).toEqual([0])

        // Verify the low-level flag bit 1 (late duplicate) stays 0 when clean and
        // bit 2 (4) is always set by the Wave 8 WASM binary.
        const {exports} = await WebAssembly.instantiate(module)
        const memory = /** @type {WebAssembly.Memory} */ (exports.memory)
        const wasmResetHeap = /** @type {() => void} */ (exports.wasm_reset_heap)
        const wasmAlloc = /** @type {(size: number) => number} */ (exports.wasm_alloc)
        const wasmZero = /** @type {(ptr: number, len: number) => number} */ (exports.wasm_zero)
        const fusedParse = /** @type {(...args: number[]) => number} */ (exports.parse_and_encode_term_bank_token_binary_dedup)
        const raw = encoder.encode(cleanBanks[0])
        wasmResetHeap()
        const cap = 64
        const jsonPtr = wasmAlloc(raw.byteLength)
        new Uint8Array(memory.buffer, jsonPtr, raw.byteLength).set(raw)
        const outPtr = wasmAlloc(cap * 17 * 4)
        const cOutCap = 64 * 1024
        const cMetaPtr = wasmAlloc(cap * 4 * 4)
        const htPtr = wasmAlloc(256 * 4)
        wasmZero(htPtr, 256 * 4)
        const uIdxPtr = wasmAlloc(cap * 4)
        const uRowPtr = wasmAlloc(cap * 4)
        const uCntPtr = wasmAlloc(4)
        const rCntPtr = wasmAlloc(4)
        const strPtr = wasmAlloc(16 * 1024)
        const sLenPtr = wasmAlloc(cap * 4)
        const sOffPtr = wasmAlloc(cap * 8)
        const sHashPtr = wasmAlloc(cap * 8)
        const expPtr = wasmAlloc(cap * 4)
        const rdPtr = wasmAlloc(cap * 4)
        const sHtPtr = wasmAlloc(256 * 4)
        wasmZero(sHtPtr, 256 * 4)
        const sUniPtr = wasmAlloc(4)
        const sBytesPtr = wasmAlloc(4)
        const rEqPtr = wasmAlloc(cap)
        const scPtr = wasmAlloc(cap * 4)
        const seqPtr = wasmAlloc(cap * 4)
        const hitPtr = wasmAlloc(4)
        const mFlagPtr = wasmAlloc(4)
        const cOutPtr = wasmAlloc(cOutCap)
        new Uint32Array(memory.buffer, mFlagPtr, 1)[0] = 3
        const rc = fusedParse(
            jsonPtr,
            raw.byteLength,
            outPtr,
            cap,
            cOutPtr,
            cOutCap,
            cMetaPtr,
            htPtr,
            256,
            uIdxPtr,
            uCntPtr,
            0,
            rCntPtr,
            strPtr,
            16 * 1024,
            sLenPtr,
            sOffPtr,
            sHashPtr,
            expPtr,
            rdPtr,
            sHtPtr,
            256,
            sUniPtr,
            sBytesPtr,
            rEqPtr,
            scPtr,
            seqPtr,
            hitPtr,
            1,
            6,
            0,
            0,
            0,
            0,
            0,
            0,
            1,
            0,
            mFlagPtr,
            0,
            0,
            uRowPtr,
        )
        expect(rc).toBeGreaterThan(0)
        expect(new Uint32Array(memory.buffer, mFlagPtr, 1)[0]).toBe(5)
    })

    test('mediaHintLateDuplicate fallback scans duplicate row via buildContentUniqueRowIndexes', async () => {
        const bytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url))
        const module = await WebAssembly.compile(bytes)
        const origInstantiate = WebAssembly.instantiate.bind(WebAssembly)
        let sawLateDuplicateCall = false
        let sawWasmZeroCall = false
        vi.resetModules()
        const spy = vi.spyOn(WebAssembly, 'instantiate').mockImplementation(
            /** @type {typeof WebAssembly.instantiate} */ (async (/** @type {WebAssembly.Module} */ mod, /** @type {WebAssembly.Imports} */ imports) => {
                const instance = await origInstantiate(mod, imports)
                if (typeof instance.exports.parse_and_encode_term_bank_token_binary_dedup !== 'function') {
                    return instance
                }
                const memory = /** @type {WebAssembly.Memory} */ (instance.exports.memory)
                const origZero = /** @type {(ptr: number, len: number) => number} */ (instance.exports.wasm_zero)
                const origFused = /** @type {(...args: number[]) => number} */ (instance.exports.parse_and_encode_term_bank_token_binary_dedup)
                /** @type {(ptr: number, len: number) => number} */
                const wrappedZero = (ptr, len) => {
                    sawWasmZeroCall = true
                    return origZero(ptr, len)
                }
                /** @type {(...args: number[]) => number} */
                const wrappedFused = (...args) => {
                    const rc = origFused(...args)
                    if (rc > 0) {
                        sawLateDuplicateCall = true
                        const metas = new Uint32Array(memory.buffer, args[2], 3 * 17)
                        // Simulate canonical row 0 lacking media hint while duplicate row 2 carries it.
                        metas[0 * 17 + 14] = 0
                        metas[2 * 17 + 14] = 1
                        new Uint32Array(memory.buffer, args[38], 1)[0] = 7 // 4 | 1 | 2
                    }
                    return rc
                }
                return {
                    exports: {
                        ...instance.exports,
                        wasm_zero: wrappedZero,
                        parse_and_encode_term_bank_token_binary_dedup: wrappedFused,
                    },
                }
            }),
        )
        try {
            const parser = await import('../ext/js/dictionary/term-bank-wasm-parser.js')
            parser.setTermBankWasmModule(module)
            const imgGloss = [{type: 'image', path: 'late.png'}]
            const banks = [
                JSON.stringify([
                    ['a', '', '', '', 1, imgGloss, 1, ''],
                    ['b', '', '', '', 1, ['plain'], 2, ''],
                ]),
                JSON.stringify([
                    ['c', '', '', '', 1, imgGloss, 1, ''],
                ]),
            ]
            /** @type {ReturnType<typeof parser.copyWasmBackedColumnChunk>[]} */
            const chunks = []
            await parser.parseTermBankWithWasmColumnChunks(banks.map((b) => encoder.encode(b)), 3, (chunk) => {
                chunks.push(parser.copyWasmBackedColumnChunk(chunk))
            }, 2, {
                computeContentHashes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                emitTermByteLists: false,
                mediaHintFastScan: true,
                validateGlossaryTypes: true,
                singleChunk: true,
            })
            expect(sawWasmZeroCall).toBe(true)
            expect(sawLateDuplicateCall).toBe(true)
            expect(chunks[0].mediaRows.map(({index}) => index)).toEqual([2])
        } finally {
            spy.mockRestore()
        }
    })

    test('initializeTermContentPlanResolution omitOffsets skips offset allocation and stays rollback-safe', () => {
        const plan = {
            uniqueCount: 3,
            sourceRowCount: 4,
            uniqueRowIndexes: new Uint32Array([0, 1, 3]),
            resolutionDeferred: true,
            resolvedFlags: new Uint8Array(0),
            resolvedOffsets: new Float64Array(0),
            resolvedLengths: new Uint32Array(0),
            resolvedDictNames: null,
            resolvedUniformDictName: void 0,
            pendingEpochs: null,
            pendingIndexes: null,
            nextEpoch: 1,
            nextUnresolvedUniqueIndex: 0,
            persistedLookupRequired: null,
        }
        initializeTermContentPlanResolution(plan, {omitOffsets: true})
        expect(plan.resolutionDeferred).toBe(false)
        expect(plan.resolvedFlags.length).toBe(3)
        expect(plan.resolvedLengths.length).toBe(3)
        expect(plan.resolvedOffsets.length).toBe(0)

        const db = new DictionaryDatabase()
        const rollback = Reflect.get(db, '_rollbackArtifactTermContentDedupPlan').bind(db)
        expect(() => rollback({
            plan,
            start: 0,
            indexes: new Uint32Array(0),
            count: 3,
            previousResolvedDictNames: null,
            previousResolvedUniformDictName: void 0,
        })).not.toThrow()

        const publish = Reflect.get(db, '_publishResolvedArtifactTermContentPlan').bind(db)
        publish(plan, 0, [], new Float64Array([10, 20, 30]), new Uint32Array([1, 1, 1]), 'raw-block-v5')
        expect(plan.resolvedOffsets.length).toBe(3)
        expect([...plan.resolvedOffsets]).toEqual([10, 20, 30])
        expect([...plan.resolvedFlags]).toEqual([1, 1, 1])
    })

    test('isTrustedWorkerContentDedupPlan rejects unregistered or tampered chunks', () => {
        const uniqueIndexList = new Uint32Array([0, 0, 1])
        const uniqueRowIndexes = new Uint32Array([0, 2])
        const forgedChunk = {
            rowCount: 3,
            contentUniqueIndexList: uniqueIndexList,
            contentDedupPlan: {
                sourceRowCount: 3,
                uniqueCount: 2,
                uniqueRowIndexes,
            },
        }
        expect(isTrustedWorkerContentDedupPlan(forgedChunk)).toBe(false)
        expect(isTrustedWorkerContentDedupPlan({})).toBe(false)
    })

    test('GroupLocalContentDedupPolicy single-word 32-bit Bloom has no false negatives and enforces limits', () => {
        const policy = new GroupLocalContentDedupPolicy({bloomBits: 1 << 22, duplicateMaxBytes: 500000, duplicateRatioDenominator: 3})
        const count = 2048
        const h1 = new Uint32Array(count)
        const h2 = new Uint32Array(count)
        const lens = new Uint32Array(count)
        for (let i = 0; i < count; ++i) {
            h1[i] = Math.imul(i + 1, 0x9e3779b1) >>> 0
            h2[i] = Math.imul(i + 7, 0x85ebca6b) >>> 0
            lens[i] = 1
        }
        const token = policy.preparePrepacked(h1, h2, lens, lens)
        expect(token).not.toBeNull()
        policy.commit(/** @type {object} */ (token), Float64Array.from(lens, (_v, i) => i), lens, 'raw-block-v5')

        const extra = 8192
        const ph1 = new Uint32Array(count + extra)
        const ph2 = new Uint32Array(count + extra)
        const plens = new Uint32Array(count + extra)
        ph1.set(h1)
        ph2.set(h2)
        plens.set(lens)
        for (let i = 0; i < extra; ++i) {
            ph1[count + i] = Math.imul(count + i + 10001, 0x9e3779b1) >>> 0
            ph2[count + i] = Math.imul(count + i + 20003, 0x85ebca6b) >>> 0
            plens[count + i] = 1
        }
        const probeToken = policy.preparePrepacked(ph1, ph2, plens, plens)
        expect(probeToken).not.toBeNull()
        expect(policy.getPreparedMetrics(/** @type {object} */ (probeToken)).possibleDuplicateBytes).toBeGreaterThanOrEqual(count)
        policy.discardPrepared(/** @type {object} */ (probeToken))

        // Re-probing 100% duplicates exceeds the 25% ratio bound and must be rejected.
        expect(policy.preparePrepacked(h1, h2, lens, lens)).toBeNull()
    })

    test('deferred content plan does not pre-allocate resolvedOffsets before initializeTermContentPlanResolution', async () => {
        const db = new DictionaryDatabase()
        const plan = {
            uniqueCount: 1,
            sourceRowCount: 1,
            uniqueRowIndexes: new Uint32Array([0]),
            resolutionDeferred: true,
            resolvedFlags: new Uint8Array(0),
            resolvedOffsets: new Float64Array(0),
            resolvedLengths: new Uint32Array(0),
            resolvedDictNames: null,
            resolvedUniformDictName: void 0,
            pendingEpochs: null,
            pendingIndexes: null,
            nextEpoch: 1,
            nextUnresolvedUniqueIndex: 0,
            persistedLookupRequired: null,
        }
        const chunk = {
            dictionary: 'test',
            rowCount: 1,
            contentRowStart: 0,
            expressionBytesList: [new Uint8Array([0x61])],
            readingBytesList: [new Uint8Array([0x61])],
            readingEqualsExpressionList: new Uint8Array([1]),
            scoreList: new Int32Array([0]),
            sequenceList: new Int32Array([1]),
            contentBytesList: [],
            contentHash1List: new Uint32Array(0),
            contentHash2List: new Uint32Array(0),
            contentBytesBuffer: new Uint8Array(4),
            contentBytesBaseOffset: 0,
            contentMetaList: new Uint32Array([0, 4, 1, 2]),
            contentUniqueIndexList: new Uint32Array([0]),
            contentDedupPlan: plan,
            contentDictNameList: null,
            uniformContentDictName: 'raw-v6',
            useResolvedContentReferences: true,
        }
        Reflect.set(db, '_bulkImportTransactionOpen', true)
        Reflect.set(db, '_experimentalGroupLocalContentDedup', false)
        const resolve = Reflect.get(db, '_resolveArtifactTermContentDedup').bind(db)
        await expect(resolve(chunk, false, false, false)).resolves.toBeDefined()
        expect(plan.resolutionDeferred).toBe(false)
        expect(plan.resolvedOffsets.length).toBe(1)
    })

    test('_publishArtifactTermContentMetadata validates distinct lengths and accepts validated identical lengths', () => {
        const db = new DictionaryDatabase()
        const publishMeta = Reflect.get(db, '_publishArtifactTermContentMetadata').bind(db)
        const lengths = new Uint32Array([1, 1, 1])
        const offsets = new Float64Array([10, 20, 30])
        const baseState = {
            count: 3,
            contentOffsets: new Float64Array(0),
            contentLengths: new Uint32Array(0),
            resolvedContentDictNames: 'raw-block-v5',
            pendingRowToUniqueIndex: null,
            pendingContentBytes: [],
            pendingContentHash1s: [],
            pendingContentHash2s: [],
            pendingOffsets: offsets,
            pendingLengths: lengths,
            pendingResolvedDictNames: 'raw-block-v5',
            pendingContentSpans: {buffer: new Uint8Array(0), offsets: new Uint32Array(0), lengths},
            contentDedupPlan: {uniqueCount: 3, resolvedFlags: new Uint8Array([1, 1, 1]), resolvedOffsets: offsets, resolvedLengths: lengths, resolvedDictNames: null, resolvedUniformDictName: 'raw-block-v5', pendingEpochs: null, pendingIndexes: null, nextEpoch: 1},
            contentUniqueIndexList: new Uint32Array([0, 1, 2]),
            metadataValidated: true,
            useResolvedContentReferences: true,
            publishGlobalMetadata: false,
        }
        expect(publishMeta(baseState)).toBe('raw-block-v5')
        expect(() => publishMeta({
            ...baseState,
            pendingContentSpans: {buffer: new Uint8Array(0), offsets: new Uint32Array(0), lengths: new Uint32Array([1, 2, 1])},
        })).toThrow('Invalid staged term content metadata length')
    })

    test('TermContentOpfsStore post-import content cache limit respects deviceMemory', () => {
        const origDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'deviceMemory')
        try {
            Object.defineProperty(globalThis.navigator, 'deviceMemory', {value: 4, configurable: true})
            const lowStore = new TermContentOpfsStore()
            expect(Reflect.get(lowStore, '_maxPostImportContentCacheBytes')).toBe(32 * 1024 * 1024)

            Object.defineProperty(globalThis.navigator, 'deviceMemory', {value: 8, configurable: true})
            const highStore = new TermContentOpfsStore()
            expect(Reflect.get(highStore, '_maxPostImportContentCacheBytes')).toBe(128 * 1024 * 1024)
        } finally {
            if (typeof origDescriptor !== 'undefined') {
                Object.defineProperty(globalThis.navigator, 'deviceMemory', origDescriptor)
            } else {
                Reflect.deleteProperty(globalThis.navigator, 'deviceMemory')
            }
        }
    })
})
