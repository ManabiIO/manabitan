/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {describe, expect, test} from 'vitest'
import {encodeV9DeltaPlanes} from '../ext/js/dictionary/term-lookup-index.js'
import {decodeRawTermContentTokenGlossaryJson} from '../ext/js/dictionary/raw-term-content.js'
import {
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */
const parserExports = await (async () => {
    const bytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url))
    const wasmModule = await WebAssembly.compile(bytes)
    setTermBankWasmModule(wasmModule)
    const instance = await WebAssembly.instantiate(wasmModule, {})
    return /** @type {typeof parserExports} */ (instance.exports)
})()

/**
 * @param {string} glossaryJson
 * @returns {Promise<{mediaHint: boolean, decodedJson: string}>}
 */
async function parseAndDecode(glossaryJson) {
    const bankBytes = encoder.encode(`[["expr","read","","",0,${glossaryJson},0,""]]`)
    /** @type {Uint8Array|null} */
    let encodedRow = null
    await parseTermBankWithWasmColumnChunks(
        [bankBytes],
        3,
        (chunk) => {
            if (chunk.contentBytesBuffer instanceof Uint8Array && chunk.contentMetaList instanceof Uint32Array) {
                const start = chunk.contentMetaList[0] + (chunk.contentBytesBaseOffset ?? 0)
                const len = chunk.contentMetaList[1]
                encodedRow = Uint8Array.from(chunk.contentBytesBuffer.subarray(start, start + len))
            }
        },
        1,
        {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            singleChunk: true,
            prepareLookupIndexes: false,
            mediaHintFastScan: true,
            validateGlossaryTypes: true,
        },
    )
    if (encodedRow === null) { throw new Error('Expected encoded token row') }
    const row = /** @type {Uint8Array} */ (encodedRow)
    let pos = 4
    let nuls = 0
    while (pos < row.byteLength && nuls < 3) {
        if (row[pos++] === 0) { ++nuls }
    }
    const tokenBytes = row.subarray(pos)
    const decoded = decodeRawTermContentTokenGlossaryJson(tokenBytes, 0, tokenBytes.byteLength, decoder)
    if (decoded === null) { throw new Error('Expected decoded token glossary JSON') }
    const wasm = parserExports
    wasm.wasm_reset_heap()
    const jsonPtr = wasm.wasm_alloc(Math.max(16, bankBytes.byteLength))
    const metaPtr = wasm.wasm_alloc(17 * 4 * 2)
    new Uint8Array(wasm.memory.buffer, jsonPtr, bankBytes.byteLength).set(bankBytes)
    const count = wasm.parse_term_bank_with_media_hints(jsonPtr, bankBytes.byteLength, metaPtr, 2, 0, 0, 1)
    if (count !== 1) { throw new Error(`Expected 1 parsed row, got ${count}`) }
    const meta = new Uint32Array(wasm.memory.buffer, metaPtr, 17)
    const mediaHint = meta[14] !== 0
    return {mediaHint, decodedJson: decoded}
}

describe('Wave 12B WASM encode_v9_delta_planes', () => {
    test.each([
        {flags: 0, rowCount: 0, keyCount: 0, seqCount: 0},
        {flags: 0, rowCount: 1, keyCount: 0, seqCount: 1},
        {flags: 4, rowCount: 7, keyCount: 0, seqCount: 5},
        {flags: 8, rowCount: 9, keyCount: 5, seqCount: 6},
        {flags: 12, rowCount: 17, keyCount: 11, seqCount: 9},
        {flags: 0, rowCount: 33, keyCount: 13, seqCount: 15},
        {flags: 4 | 8, rowCount: 25, keyCount: 19, seqCount: 20},
    ])('matches JS encodeV9DeltaPlanes bit-for-bit: %o', ({flags, rowCount, keyCount, seqCount}) => {
        const align4 = (/** @type {number} */ n) => (n + 3) & ~3
        const start = (flags & 8) !== 0 ? align4(keyCount) : keyCount * 2
        const n = rowCount * ((flags & 4) !== 0 ? 2 : 3)
        const seqStart = align4(start + n * 2)
        const total = seqStart + seqCount * 4
        const src = new Uint8Array(total)
        for (let i = 0; i < start; ++i) { src[i] = (i * 37 + 13) & 0xff }
        const rows = new Int16Array(src.buffer, start, n)
        for (let i = 0; i < n; ++i) {
            rows[i] = i === 0 ? -32768 : (i === 1 ? 32767 : ((i * 7919) % 65535) - 32767)
        }
        const seqs = new Int32Array(src.buffer, seqStart, seqCount)
        for (let i = 0; i < seqCount; ++i) {
            seqs[i] = i === 0 ? -2147483648 : (i === 1 ? 2147483647 : ((i * 2654435761) | 0))
        }
        const expected = encodeV9DeltaPlanes(src, flags, rowCount, keyCount)
        const wasm = parserExports
        expect(typeof wasm.encode_v9_delta_planes).toBe('function')
        wasm.wasm_reset_heap()
        const srcPtr = wasm.wasm_alloc(Math.max(16, total))
        const dstPtr = wasm.wasm_alloc(Math.max(16, total))
        new Uint8Array(wasm.memory.buffer, srcPtr, total).set(src)
        new Uint8Array(wasm.memory.buffer, dstPtr, total).fill(0xaa)
        const rc = /** @type {NonNullable<typeof wasm.encode_v9_delta_planes>} */ (wasm.encode_v9_delta_planes)(srcPtr, total, dstPtr, flags, rowCount, keyCount)
        expect(rc).toBe(total)
        const actual = new Uint8Array(wasm.memory.buffer, dstPtr, total)
        expect([...actual]).toEqual([...expected])
    })

    test('rejects overlapping src/dst and invalid lengths', () => {
        const wasm = parserExports
        wasm.wasm_reset_heap()
        const ptr = wasm.wasm_alloc(64)
        const fn = /** @type {NonNullable<typeof wasm.encode_v9_delta_planes>} */ (wasm.encode_v9_delta_planes)
        expect(fn(ptr, 32, ptr + 8, 0, 2, 0)).toBe(-1)
        expect(fn(ptr, 3, ptr + 32, 0, 2, 0)).toBe(-1)
        expect(fn(0, 16, ptr, 0, 2, 0)).toBe(-1)
        const end = wasm.memory.buffer.byteLength
        expect(fn(end - 4, 4, ptr, 0, 0, 0)).toBe(4)
        expect(fn(end - 2, 4, ptr, 0, 0, 0)).toBe(-1)
        expect(fn(ptr, 4, end - 2, 0, 0, 0)).toBe(-1)
    })
})

describe('Wave 12B Jitendex redirect-glossary & attribution fast paths', () => {
    test('round-trips redirect-glossary with string content and array+ruby content', async () => {
        const strRedir = '[{"type": "structured-content", "content": {"tag": "div", "lang": "ja", "data": {"content": "redirect-glossary"}, "content": ["⟶", {"tag": "a", "href": "?query=abc", "content": "Ｎ響"}]}}]'
        const arrRedir = '[{"type": "structured-content", "content": {"tag": "div", "lang": "ja", "data": {"content": "redirect-glossary"}, "content": ["⟶", {"tag": "a", "href": "?query=%EF%BC%AE%E9%9F%BF", "content": [{"tag": "ruby", "content": ["Ｎ", {"tag": "rt", "content": "エヌ"}]}, "・", {"tag": "ruby", "content": ["響", {"tag": "rt", "content": "きょう"}]}]}]}}]'
        for (const glossary of [strRedir, arrRedir]) {
            const {decodedJson, mediaHint} = await parseAndDecode(glossary)
            expect(JSON.parse(decodedJson)).toEqual(JSON.parse(glossary))
            expect(mediaHint).toBe(false)
        }
    })

    test('round-trips Jitendex attribution footer and preserves media_hint', async () => {
        const attr = '[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "sense-group"}, "content": [{"tag": "div", "data": {"content": "sense"}, "content": "hello"}]}, {"tag": "div", "data": {"content": "attribution"}, "content": {"tag": "a", "href": "https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=1000000", "content": "JMdict"}}]}]'
        const {decodedJson, mediaHint} = await parseAndDecode(attr)
        expect(JSON.parse(decodedJson)).toEqual(JSON.parse(attr))
        expect(mediaHint).toBe(false)

        const attrWithMedia = '[{"type": "structured-content", "content": {"tag": "div", "lang": "ja", "data": {"content": "redirect-glossary"}, "content": ["⟶", {"tag": "a", "href": "?query=x", "content": "img"}]}}]'
        const mediaRes = await parseAndDecode(attrWithMedia)
        expect(JSON.parse(mediaRes.decodedJson)).toEqual(JSON.parse(attrWithMedia))
        expect(mediaRes.mediaHint).toBe(true)
    })

    test('counts the attribution footer and its nested objects toward the JSON depth limit', async () => {
        const footer = '{"tag": "div", "data": {"content": "attribution"}, "content": {"tag": "a", "href": "https://example.com", "content": "text"}}'
        const nested = (/** @type {number} */ depth) => '[{"type": "structured-content", "content": ' + '['.repeat(depth) + footer + ']'.repeat(depth) + '}]'
        const valid = nested(252)
        expect(JSON.parse((await parseAndDecode(valid)).decodedJson)).toEqual(JSON.parse(valid))
        await expect(parseAndDecode(nested(253))).rejects.toThrow()
    })

    test('still rejects malformed redirect-glossary and attribution JSON', async () => {
        const badRedir = '[{"type": "structured-content", "content": {"tag": "div", "lang": "ja", "data": {"content": "redirect-glossary"}, "content": ["⟶", {"tag": "a", "href": "?query=bad\\q", "content": "x"}]}}]'
        const badAttr = '[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "attribution"}, "content": {"tag": "a", "href": "https://example.com", "content": "unterminated}}]}]'
        await expect(parseAndDecode(badRedir)).rejects.toThrow()
        await expect(parseAndDecode(badAttr)).rejects.toThrow()
    })

    test('preserves spaced and compact tokenization when non-token braces appear', async () => {
        const spacedWithBraces = '[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "sense"}, "content": "set {a, b} and {1} and {\\"x\\": 1} plus }foo and },bar"}, {"tag": "div", "data": {"content": "attribution"}, "content": {"tag": "a", "href": "https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=1", "content": "JMdict"}}]}]'
        const compactWithBraces = '[{"type":"structured-content","content":[{"tag":"div","data":{"content":"sense"},"content":"math {x} and {y} and }z"}]}]'
        for (const glossary of [spacedWithBraces, compactWithBraces]) {
            const {decodedJson} = await parseAndDecode(glossary)
            expect(JSON.parse(decodedJson)).toEqual(JSON.parse(glossary))
        }
    })
})
