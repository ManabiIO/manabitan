/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {
    decodeRawTermContentTokenGlossaryJson,
} from '../ext/js/dictionary/raw-term-content.js'
import {
    getParallelTermBankParserWorkerCount,
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
    withColumnarContentBlocksNative,
} from '../ext/js/dictionary/term-bank-wasm-parser.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

/** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */
const parserExports = await (async () => {
    const bytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url))
    const wasmModule = await WebAssembly.compile(bytes)
    setTermBankWasmModule(wasmModule)
    const instance = await WebAssembly.instantiate(wasmModule, {})
    return /** @type {typeof parserExports} */ (instance.exports)
})()

afterEach(() => {
    if (originalNavigator === undefined) {
        Reflect.deleteProperty(globalThis, 'navigator')
    } else {
        Object.defineProperty(globalThis, 'navigator', originalNavigator)
    }
})

/**
 * Encodes one glossary JSON string through the production token-binary WASM path
 * and returns the glossary token payload slice starting at its marker byte.
 * @param {string} glossaryJson
 * @returns {Promise<Uint8Array>}
 */
async function encodeTokenGlossary(glossaryJson) {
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
            } else if (chunk.contentBytesList.length > 0) {
                encodedRow = Uint8Array.from(chunk.contentBytesList[0])
            }
        },
        1,
        {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            singleChunk: true,
            prepareLookupIndexes: false,
        },
    )
    if (encodedRow === null) { throw new Error('Expected encoded token row') }
    const row = /** @type {Uint8Array} */ (encodedRow)
    let pos = 4
    let nuls = 0
    while (pos < row.byteLength && nuls < 3) {
        if (row[pos++] === 0) { ++nuls }
    }
    return row.subarray(pos)
}

/**
 * Checks whether a token stream contains the 2-byte escape sequence `[0x1f, extCode]`.
 * @param {Uint8Array} payload
 * @param {number} extCode
 * @returns {boolean}
 */
function hasExtToken(payload, extCode) {
    for (let i = 0; i + 1 < payload.byteLength; ++i) {
        if (payload[i] === 0x1f && payload[i + 1] === extCode) { return true }
    }
    return false
}

/**
 * Packs MBR6 records via native `pack_columnar_content_blocks` and returns the block header flags.
 * @param {string[]} records
 * @param {boolean} compactKana
 * @returns {number|null}
 */
function packHeaderFlags(records, compactKana) {
    const bufs = records.map((r) => encoder.encode(r))
    const total = bufs.reduce((s, b) => s + b.byteLength, 0)
    const source = new Uint8Array(total)
    const meta = new Uint32Array(bufs.length * 4)
    let pos = 0
    for (let i = 0; i < bufs.length; ++i) {
        source.set(bufs[i], pos)
        meta[i * 4] = pos
        meta[i * 4 + 1] = bufs[i].byteLength
        meta[i * 4 + 2] = i + 1
        meta[i * 4 + 3] = i + 1001
        pos += bufs[i].byteLength
    }
    return withColumnarContentBlocksNative(parserExports, {
        source,
        contentMeta: meta,
        uniqueRowIndexes: new Uint32Array(0),
        uniqueCount: bufs.length,
        useUniqueMeta: true,
        targetBytes: 2 * 1024 * 1024,
        compactDedup: true,
        noNulGuaranteed: true,
        compactKana,
    }, (packed) => {
        const b = packed.packedBuffer.subarray(packed.blockOffsets[0], packed.blockOffsets[0] + packed.blockUncompressedLengths[0])
        return new DataView(b.buffer, b.byteOffset + 20, 4).getUint32(0, true)
    })
}

describe('Wave 12A 4-core worker count, Jitendex/WTY/JMdict tokens & MBC5 gating', () => {
    test('Jitendex 0x04 tokens 0x4a..0x55 round-trip verbatim including escaped listStyleType and followups', async () => {
        const sample = [
            '[{"type": "structured-content", "content": [',
            '{"tag": "div", "lang": "ja", "data": {"content": "redirect-glossary"}, "content": ["⟶", {"tag": "a", "href": "?query=%E5%8A%B4&wildcards=off&primary_reading=%E3%82%8D%E3%81%86", "content": "労働"}]},',
            '{"tag": "ul", "lang": "ja", "data": {"content": "sense-groups"}, "content": [',
            '{"tag": "li", "style": {"listStyleType": "\\"①\\""}, "data": {"content": "sense-group"}, "content": [',
            '{"tag": "span", "lang": "en", "data": {"content": "reference-label"}, "content": "Antonym"},',
            '{"tag": "div", "data": {"class": "extra-label", "content": "sense-note-label"}, "content": "Note"},',
            '{"tag": "div", "data": {"class": "extra-content", "content": "sense-note-content"}, "content": "ok"},',
            '{"tag": "div", "data": {"content": "example-sentence-a"}, "content": {"tag": "span", "lang": "ja", "content": ["例文"]}},',
            '{"tag": "div", "content": {"tag": "div", "data": {"class": "extra-box", "content": "xref"}, "content": ["x"]}},',
            '{"tag": "div", "content": {"tag": "div", "data": {"class": "extra-box", "content": "example-sentence"}, "content": ["y"]}}]}]},',
            '{"tag": "div", "data": {"content": "attribution"}, "content": {"tag": "a", "href": "https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=1916940", "content": "JMdict"}}]}]',
        ].join('')
        const payload = await encodeTokenGlossary(sample)
        expect(payload[0]).toBe(0x04)
        expect(decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, decoder)).toBe(sample)
        for (const code of [0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x50, 0x51, 0x52, 0x53, 0x54]) {
            expect(hasExtToken(payload, code), `expected 0x1f 0x${code.toString(16)}`).toBe(true)
        }
        // Standalone span lang=ja content=[ emits 0x55.
        const standalone = '[{"type": "structured-content", "content": [{"tag": "span", "lang": "ja", "content": ["日本語のテスト文字列です。十分に長い構造化コンテンツ。"]}]}]'
        const standalonePayload = await encodeTokenGlossary(standalone)
        expect(standalonePayload[0]).toBe(0x04)
        expect(decodeRawTermContentTokenGlossaryJson(standalonePayload, 0, standalonePayload.byteLength, decoder)).toBe(standalone)
        expect(hasExtToken(standalonePayload, 0x55)).toBe(true)
    })

    test('0x05 compact-ext stops eating child opening brace before "tag":" so child token emits', async () => {
        const wtySample = [
            '[{"type":"structured-content","content":[{"tag":"div","data":{"content":"root"},',
            '"content":{"tag":"div","data":{"content":"child-block"},"content":"hello world padding text for minimum length"}}]}]',
        ].join('')
        const payload = await encodeTokenGlossary(wtySample)
        expect(payload[0]).toBe(0x05)
        expect(decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, decoder)).toBe(wtySample)
        expect(payload.includes(0x1c)).toBe(true)
        expect(payload.includes(0x1b)).toBe(false)
    })

    test('0x06 JMdict tokens 0x2a and 0x2b round-trip nested see-also wrapper and textAlign left', async () => {
        const jmSample = '[{"content":{"content":[{"content":"first padding entry text for encoding"},{"content":{"content":["see: ",{"content":"example target","style":{"textAlign":"left"},"tag":"a"}]}}]},"type":"structured-content"}]'
        const payload = await encodeTokenGlossary(jmSample)
        expect(payload[0]).toBe(0x06)
        expect(decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, decoder)).toBe(jmSample)
        expect(hasExtToken(payload, 0x2a)).toBe(true)
        expect(hasExtToken(payload, 0x2b)).toBe(true)
    })

    test('MBC5 requires >=12% kana sample for compact_kana and >=48B for 0x07 backrefs', () => {
        const fivePctKana = [
            `MBR6"r0"\0"d"\0"t"\0["${'a'.repeat(180)}あいう${'b'.repeat(180)}"]`,
            `MBR6"r1"\0"d"\0"t"\0["${'c'.repeat(360)}"]`,
        ]
        expect(((packHeaderFlags(fivePctKana, true) ?? 0) & 0x20000000) !== 0).toBe(false)

        const twentyPctKana = [
            `MBR6"r0"\0"d"\0"t"\0["${'あいうえお'.repeat(20)}${'a'.repeat(100)}"]`,
            `MBR6"r1"\0"d"\0"t"\0["${'かきくけこ'.repeat(20)}${'b'.repeat(100)}"]`,
        ]
        expect(((packHeaderFlags(twentyPctKana, true) ?? 0) & 0x20000000) !== 0).toBe(true)

        const shortShared = '["short shared text"]'
        expect(((packHeaderFlags([
            `MBR6"r0"\0"d"\0"t"\0${shortShared}`,
            `MBR6"r1"\0"d"\0"t"\0${shortShared}`,
            `MBR6"r2"\0"d"\0"t"\0${shortShared}`,
        ], false) ?? 0) & 0x80000000) !== 0).toBe(false)

        const longShared = '["identical shared glossary payload well over forty-eight bytes long"]'
        expect(((packHeaderFlags([
            `MBR6"r0"\0"d"\0"t"\0${longShared}`,
            `MBR6"r1"\0"d"\0"t"\0${longShared}`,
            `MBR6"r2"\0"d"\0"t"\0${longShared}`,
        ], false) ?? 0) & 0x80000000) !== 0).toBe(true)
    })

    test('4-core parser worker policy uses 4 workers unless constrained or disabled', () => {
        for (const deviceMemory of [8, undefined]) {
            vi.stubGlobal('navigator', {hardwareConcurrency: 4, deviceMemory})
            expect(getParallelTermBankParserWorkerCount()).toBe(4)
            expect(getParallelTermBankParserWorkerCount({experimentalParserWorkers3: false})).toBe(2)
        }
        vi.stubGlobal('navigator', {hardwareConcurrency: 4, deviceMemory: 4})
        expect(getParallelTermBankParserWorkerCount()).toBe(2)
    })
})
