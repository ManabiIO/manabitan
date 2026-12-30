/* SPDX-License-Identifier: GPL-3.0-or-later */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {describe, expect, test, vi} from 'vitest'
import {prewarmColumnarContentBlockDecode} from '../ext/js/dictionary/term-content-block-store.js'
import {TermRecordOpfsStore} from '../ext/js/dictionary/term-record-opfs-store.js'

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

    test('prewarmColumnarContentBlockDecode and prewarmLookupDecoder are idempotent', () => {
        const first = prewarmColumnarContentBlockDecode()
        const second = prewarmColumnarContentBlockDecode()
        expect(first).not.toBeNull()
        expect(new TextDecoder().decode(/** @type {Uint8Array} */ (first))).toBe('MBR6""\0""\0""\0["a"]')
        expect(second).toStrictEqual(first)

        const store = new TermRecordOpfsStore()
        expect(() => store.prewarmLookupDecoder()).not.toThrow()
        expect(() => store.prewarmLookupDecoder()).not.toThrow()
    })
})
