/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {GroupLocalContentDedupPolicy} from '../ext/js/dictionary/group-local-content-dedup-policy.js'
import {parseTermBankWithWasmColumnChunks, setTermBankWasmModule} from '../ext/js/dictionary/term-bank-wasm-parser.js'
import {
    createNativePackedRecordFieldsValidator,
    createNativePackedRunsRestorer,
    createNativeRestoreAndValidatePackedRecordFields,
} from '../ext/js/dictionary/term-lookup-native-validation.js'
import {V9_FLAG_DELTA_PLANES} from '../ext/js/dictionary/term-lookup-index.js'
import {restorePackedRecordFieldDeltas} from '../ext/js/dictionary/term-record-packed-fields.js'
import {assignLptDecodeLanes} from '../ext/js/dictionary/zstd-term-content.js'

const validatorInstance = await (async () => {
    const bytes = await readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url))
    const mod = await WebAssembly.compile(bytes)
    return await WebAssembly.instantiate(mod, {})
})()

describe('Wave 12C LPT decode lane balancing', () => {
    test('splits 4 equal blocks 2-vs-2 on 2-core (1 worker)', () => {
        const lanes = assignLptDecodeLanes([1000, 1000, 1000, 1000], 1)
        expect(lanes).toHaveLength(2)
        expect(lanes[0]).toHaveLength(2)
        expect(lanes[1]).toHaveLength(2)
    })

    test('balances skewed jobs across 1 local + 1 worker lane', () => {
        const lanes = assignLptDecodeLanes([10, 40, 20, 30, 15, 25], 1)
        expect(lanes).toHaveLength(2)
        const sizes = [10, 40, 20, 30, 15, 25]
        const load0 = lanes[0].reduce((a, i) => a + sizes[i], 0)
        const load1 = lanes[1].reduce((a, i) => a + sizes[i], 0)
        expect(Math.abs(load0 - load1)).toBeLessThanOrEqual(10)
    })

    test('places lightest non-empty lane on lane 0 and breaks ties by smaller max item', () => {
        const tie = assignLptDecodeLanes([300000, 600000, 100000, 800000], 1)
        expect(tie[0]).toEqual([1, 0])
        expect(tie[1]).toEqual([3, 2])

        const twoWorkers = assignLptDecodeLanes([300000, 600000, 100000, 800000], 2)
        expect(twoWorkers[0]).toEqual([0, 2])
        expect(twoWorkers[0]).not.toContain(3)

        const twoBlocks = assignLptDecodeLanes([900, 100], 2)
        expect(twoBlocks[0]).toEqual([1])
        expect(twoBlocks.filter((lane) => lane.length > 0)).toHaveLength(2)
    })
})

describe('Wave 12C fused restoreAndValidatePackedRecordFields', () => {
    test('rejects oversized delta frames before mutating the encoded runs', () => {
        const n = 60000
        const delta = new Uint8Array(36 + n * 9)
        new Uint32Array(delta.buffer).set([0x3546524d, n, 2, 5, 2 | 8 | 32 | 64 | 128, 0, n, 0, 1])
        const fused = createNativeRestoreAndValidatePackedRecordFields(validatorInstance)
        expect(() => restorePackedRecordFieldDeltas(delta)).toThrow()
        expect(fused?.(delta, n, n)).toBeNull()
        expect(delta[16] & 128).toBe(128)
    })

    test('matches separate restorePackedRuns + validatePackedRecordFields on valid MRF5 and delta-MRF5', () => {
        const restore = createNativePackedRunsRestorer(validatorInstance)
        const validate = createNativePackedRecordFieldsValidator(validatorInstance)
        const fused = createNativeRestoreAndValidatePackedRecordFields(validatorInstance)
        expect(restore).not.toBeNull()
        expect(validate).not.toBeNull()
        expect(fused).not.toBeNull()

        // Valid 1-row MRF5 offset-run (no delta flag).
        const plain = new Uint8Array(44)
        const hdr = new Uint32Array(plain.buffer, 0, 10)
        hdr[0] = 0x3546524d
        hdr[1] = 1
        hdr[2] = 1
        hdr[3] = 5
        hdr[4] = 1 | 8 | 16
        hdr[5] = 0
        hdr[6] = 1
        hdr[7] = 0
        hdr[8] = 0
        hdr[9] = 0
        plain[40] = 1

        const expected = validate?.(new Uint8Array(plain), 1, 1)
        const actual = fused?.(new Uint8Array(plain), 1, 1)
        expect(expected).not.toBeNull()
        expect([...(actual ?? [])]).toEqual([...(expected ?? [])])

        // Valid 2-row delta-encoded MRF5 (flag 128 + offset_runs + inline_block_runs + unit_lengths).
        const n = 2
        const delta = new Uint8Array(28 + 4 + n * 8)
        const dHdr = new Uint32Array(delta.buffer, 0, 8)
        dHdr[0] = 0x3546524d
        dHdr[1] = 2
        dHdr[2] = 1
        dHdr[3] = 5
        dHdr[4] = 1 | 8 | 32 | 64 | 128
        dHdr[5] = 0
        dHdr[6] = n
        dHdr[7] = 0
        // Plane-encoded 2 runs: run0=(offset=0, mode=0), run1=(offset=1, mode=0) -> distance=[0,0], mode=[0,0].
        const refCopy = new Uint8Array(delta)
        const fusedCopy = new Uint8Array(delta)
        restorePackedRecordFieldDeltas(refCopy, restore)
        const expDelta = validate?.(refCopy, 2, n)
        const actDelta = fused?.(fusedCopy, 2, n)
        expect(expDelta).not.toBeNull()
        expect([...(actDelta ?? [])]).toEqual([...(expDelta ?? [])])
        expect([...fusedCopy]).toEqual([...refCopy])

        // Corrupt magic rejected cleanly.
        const bad = new Uint8Array(delta)
        bad[0] = 0
        expect(fused?.(bad, 2, n)).toBeNull()
    })
})

describe('Wave 12C GroupLocalContentDedupPolicy L2-resident bloomBits', () => {
    test('detects duplicates cleanly with bloomBits 1 << 23 without mutating on prepare', () => {
        const policy = new GroupLocalContentDedupPolicy({bloomBits: 1 << 23, duplicateRatioDenominator: 1})
        const h1a = new Uint32Array([0x12345678, 0x9abcdef0])
        const h2a = new Uint32Array([0x87654321, 0x0fedcba9])
        const lens = new Uint32Array([100, 200])
        const t1 = policy.preparePrepacked(h1a, h2a, lens)
        expect(t1).not.toBeNull()
        if (t1 === null) { return }
        expect(policy.getPreparedMetrics(t1).possibleDuplicateBytes).toBe(0)
        policy.commit(t1, new Float64Array([0, 100]), lens, 'raw')
        const t2 = policy.preparePrepacked(h1a, h2a, lens)
        expect(t2).not.toBeNull()
        if (t2 === null) { return }
        expect(policy.getPreparedMetrics(t2).possibleDuplicateBytes).toBe(300)
    })
})

describe('Wave 12C SORTED_FC dead fcBytes slab reuse regression', () => {
    test('preserves SORTED_FC and DELTA_PLANES inside non-compact scratch budget', async () => {
        const parserBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url))
        setTermBankWasmModule(await WebAssembly.compile(parserBytes))
        // 10k rows with 16-byte ASCII expressions -> ~160 KiB keys (>= 96 KiB SORTED_FC gate).
        const rows = new Array(10000)
        for (let i = 0; i < rows.length; ++i) {
            const key = `character_${String(i).padStart(6, '0')}`
            rows[i] = `["${key}","${key}","","",0,[{"type":"structured-content","content":"desc"}],${i + 1},""]`
        }
        const bankBytes = new TextEncoder().encode(`[${rows.join(',')}]`)
        /** @type {number|null} */
        let observedFlags = null
        // Stub compressor shrinks payload deterministically without loading Zstd WASM.
        const shrink = (/** @type {Uint8Array} */ src) => new Uint8Array(Math.max(16, Math.floor(src.byteLength / 4)))
        await parseTermBankWithWasmColumnChunks(
            [bankBytes],
            3,
            (chunk) => {
                const first = chunk.preparedLookupIndexes?.values().next().value
                if (first?.bytes instanceof Uint8Array && first.bytes.byteLength >= 44) {
                    observedFlags = new DataView(first.bytes.buffer, first.bytes.byteOffset, 44).getUint32(40, true)
                }
            },
            10000,
            {
                computeContentHashes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                useNativeStringPlan: true,
                singleChunk: true,
                prepareLookupIndexes: true,
                prepareLookupRoute: true,
                omitPreparedPlanStrings: true,
                compactStorageTarget: false,
                balancedStorageTarget: false,
                compressLookupKeys: shrink,
            },
        )
        expect(observedFlags).not.toBeNull()
        const flags = observedFlags ?? 0
        expect(flags & (128 | 256 | 512)).toBe(128 | 256 | 512)
        expect(flags & V9_FLAG_DELTA_PLANES).toBe(V9_FLAG_DELTA_PLANES)
    })
})
