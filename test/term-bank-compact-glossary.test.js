/* Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {Buffer} from 'node:buffer'
import {beforeAll, describe, expect, test} from 'vitest'
import {
    consumeLastTermBankWasmParseProfile,
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js'
import {decodeRawTermContentTokenBinary, decodeRawTermContentTokenHeader} from '../ext/js/dictionary/raw-term-content.js'
import {hashTermEntryContentBytesPair} from '../ext/js/dictionary/term-entry-content-hash.js'

/** @typedef {import('dictionary-importer').ImportExperiments} Experiments */
/** @typedef {{bytes: Uint8Array, expression: Uint8Array, reading: Uint8Array, score: number, sequence: number|undefined, readingEqualsExpression: number|boolean, media: Array<{expression: string, reading: string, glossaryJson: string}>}} Row */
const encoder = new TextEncoder()
const decoder = new TextDecoder()

beforeAll(async () => {
    setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))))
})

/**
 * @param {string[]} tokens Exact JSON string tokens, including their quotes.
 * @param {boolean} multiple
 * @returns {string}
 */
function glossary(tokens, multiple) {
    const leaves = tokens.map((token) => `{"content":${token},"tag":"li"}`).join(',')
    return `[{"content":{"content":${multiple ? `[${leaves}]` : leaves},"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]`
}

/**
 * @param {string} content
 * @param {number} [index]
 * @param {string} [tag]
 * @returns {string}
 */
function row(content, index = 0, tag = 'noun') {
    return `["語${index}","ご${index}",${JSON.stringify(tag)},"v1",${index - 3},${content},${index},"common"]`
}

/**
 * @param {string[]} banks
 * @param {Experiments & {compactContentMetadata?: boolean}} options
 * @returns {Promise<{rows: Row[], profile: NonNullable<ReturnType<typeof consumeLastTermBankWasmParseProfile>>}>}
 */
async function parse(banks, options) {
    /** @type {Row[]} */
    const rows = []
    await parseTermBankWithWasmColumnChunks(banks.map((bank) => encoder.encode(bank)), 3, (chunk) => {
        const plan = chunk.termRecordPreinternedPlan
        const offsets = plan.stringOffsets ?? new Uint32Array(plan.stringLengths.length)
        if (!(plan.stringOffsets instanceof Uint32Array)) {
            let offset = 0
            for (let i = 0; i < offsets.length; ++i) {
                offsets[i] = offset
                offset += plan.stringLengths[i]
            }
        }
        /**
         * @param {number} index
         * @returns {Uint8Array}
         */
        const key = (index) => plan.stringsBuffer.slice(offsets[index], offsets[index] + plan.stringLengths[index])
        for (let i = 0; i < chunk.rowCount; ++i) {
            let metaIndex = i
            if (chunk.contentMetaByUniqueIndex === true) {
                if (!(chunk.contentUniqueIndexList instanceof Uint32Array)) { throw new Error('Missing unique content indexes') }
                metaIndex = chunk.contentUniqueIndexList[i]
            }
            const meta = chunk.contentMetaList
            if (!(meta instanceof Uint32Array) || !(chunk.contentBytesBuffer instanceof Uint8Array)) { throw new Error('Missing content slab') }
            const start = meta[metaIndex * 4] + (chunk.contentBytesBaseOffset ?? 0)
            const length = meta[metaIndex * 4 + 1]
            expect(start).toBeGreaterThanOrEqual(0)
            expect(start + length).toBeLessThanOrEqual(chunk.contentBytesBuffer.length)
            const bytes = chunk.contentBytesBuffer.slice(start, start + length)
            expect(hashTermEntryContentBytesPair(bytes)).toEqual([meta[metaIndex * 4 + 2], meta[metaIndex * 4 + 3]])
            rows.push({
                bytes,
                expression: key(plan.expressionIndexes[i]),
                reading: key(plan.readingIndexes[i]),
                score: chunk.scoreList[i],
                sequence: chunk.sequenceList[i],
                readingEqualsExpression: chunk.readingEqualsExpressionList[i],
                media: chunk.mediaRows.filter(({index}) => index === i).map(({row: mediaRow}) => ({
                    expression: mediaRow.expression, reading: mediaRow.reading, glossaryJson: mediaRow.glossaryJson,
                })),
            })
        }
    }, 7, {
        ...options,
        experimentalFusedSingleBank: true,
        singleChunk: true,
        validateGlossaryTypes: true,
        computeContentHashes: true,
        emitContentSlab: true,
        emitTokenBinaryContent: true,
        mediaHintFastScan: true,
        prepareLookupIndexes: false,
    })
    const profile = consumeLastTermBankWasmParseProfile()
    if (profile === null) { throw new Error('Missing native profile') }
    return {rows, profile}
}

/**
 * Rebuild the old wire record using the new reader and the original field
 * tokens. This compares exact spelling as well as the hydrated JSON values.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
function reconstruct(bytes) {
    const header = decodeRawTermContentTokenHeader(bytes, decoder)
    const content = decodeRawTermContentTokenBinary(bytes, decoder)
    if (header === null || content === null) { throw new Error('Invalid native token content') }
    const json = encoder.encode(content.glossaryJson)
    const result = new Uint8Array(header.glossaryJsonOffset + json.length)
    result.set(bytes.subarray(0, header.glossaryJsonOffset))
    result[3] = 0x36
    result.set(json, header.glossaryJsonOffset)
    return result
}

/**
 * @param {Row[]} actual
 * @param {Row[]} expected
 */
function expectParity(actual, expected) {
    expect(actual).toHaveLength(expected.length)
    for (let i = 0; i < expected.length; ++i) {
        const {bytes: actualBytes, ...actualFields} = actual[i]
        const {bytes: expectedBytes, ...expectedFields} = expected[i]
        expect(actualFields).toEqual(expectedFields)
        const reconstructed = reconstruct(actualBytes)
        expect(Buffer.from(reconstructed.buffer, reconstructed.byteOffset, reconstructed.byteLength).equals(
            Buffer.from(expectedBytes.buffer, expectedBytes.byteOffset, expectedBytes.byteLength),
        )).toBe(true)
    }
}

describe('native compact glossary encoding', () => {
    test('uses MBR9 by default and preserves a per-parse explicit MBR6 opt-out', async () => {
        const banks = [`[${row(glossary(['"default glossary"'], false))}]`, '[]']
        const baseline = await parse(banks, {experimentalCompactGlossaryLists: false})
        const candidate = await parse(banks, {})
        expect(baseline.rows[0].bytes[3]).toBe(0x36)
        expect(candidate.rows[0].bytes[3]).toBe(0x39)
        expectParity(candidate.rows, baseline.rows)
        const afterOptOut = await parse(banks, {})
        expect(afterOptOut.rows[0].bytes[3]).toBe(0x39)
        expectParity(afterOptOut.rows, baseline.rows)
    })

    test.each([false, true])('preserves tokens and dedup identity with compact metadata=%s', async (compactContentMetadata) => {
        const tokens = ['""', '"日本語😀"', '"\\u65e5\\u672c"', '"\\ud800"', '"a\\u0000b"', '"line\\n\\tend"', JSON.stringify('a\\b"c'), '"image"', '"img"', '"\\u0069mage"']
        const glossaries = tokens.map((token) => glossary([token], false))
        glossaries.push(glossary([tokens[0]], true), glossary(tokens, true))
        const sources = [`[${glossaries.map((value, index) => row(value, index)).join(',')}]`,
            `[${row(glossaries[1], 99)},${row(glossaries[1], 100)},${row(glossaries[1], 101, 'different')}]`]
        const baseline = await parse(sources, {experimentalCompactGlossaryLists: false, compactContentMetadata})
        const candidate = await parse(sources, {experimentalCompactGlossaryLists: true, compactContentMetadata})
        expectParity(candidate.rows, baseline.rows)
        expect(candidate.profile.fusedParseAttempts).toBe(1)
        expect(candidate.profile.fusedParseFallbacks).toBe(0)
        expect(candidate.rows.every(({bytes}) => bytes[3] === 0x39)).toBe(true)
        expect(candidate.rows.some(({media}) => media.length > 0)).toBe(true)
        expect(candidate.rows[glossaries.length].bytes).toEqual(candidate.rows[glossaries.length + 1].bytes)
        expect(candidate.rows[glossaries.length].bytes).not.toEqual(candidate.rows[glossaries.length + 2].bytes)
        expect(candidate.rows.reduce((sum, {bytes}) => sum + bytes.length, 0)).toBeLessThan(baseline.rows.reduce((sum, {bytes}) => sum + bytes.length, 0))
    })

    test.each([false, true])('retains strict fallback spellings with spans=%s', async (experimentalTermBankSpans) => {
        const exact = glossary(['"meaning"'], false)
        const cases = [
            glossary([], true),
            exact.replace('"circle"', '"disc"'),
            exact.replace('"en"', '"ja"'),
            exact.replace('"content":"meaning","tag":"li"', '"tag":"li","content":"meaning"'),
            exact.replace('"content":"meaning"', '"content": "meaning"'),
            exact.replace('"content":"meaning"', '"content":{"tag":"span","content":"meaning"}'),
            '["plain definition"]',
            '[{"type":"text","text":"normalized text"}]',
            '[{"type":"image","path":"image.png"}]',
        ]
        const banks = [`[${cases.map((value, index) => row(value, index)).join(',')}]`, '[]']
        const options = {experimentalTermBankSpans}
        const baseline = await parse(banks, {...options, experimentalCompactGlossaryLists: false})
        const candidate = await parse(banks, {...options, experimentalCompactGlossaryLists: true})
        expect(candidate.rows).toEqual(baseline.rows)
        expect(candidate.rows.every(({bytes}) => bytes[3] === 0x36)).toBe(true)
    })

    test.each([false, true])('preserves repeated long lists through capacity growth and reuse=%s', async (experimentalValidatedGlossaryReuse) => {
        const large = glossary([JSON.stringify('長い説明'.repeat(1000)), '"tail"'], true)
        const values = Array.from({length: 80}, (_, index) => row(index % 3 === 0 ? glossary([JSON.stringify(String(index))], false) : large, index, index % 5 === 0 ? 'changed' : 'noun'))
        values.push(row(glossary([JSON.stringify('x'.repeat(4 * 1024 * 1024 + 1))], false), 80))
        const banks = [`[${values.slice(0, 41).join(',')}]`, `[${values.slice(41).join(',')}]`]
        const options = {experimentalValidatedGlossaryReuse, experimentalGlobalExactContentReuse: true, experimentalFastGlossaryNormalization: true}
        const baseline = await parse(banks, {...options, experimentalCompactGlossaryLists: false})
        const candidate = await parse(banks, {...options, experimentalCompactGlossaryLists: true})
        expectParity(candidate.rows, baseline.rows)
        expect(candidate.profile.fusedParseFallbacks).toBe(0)
        expect(candidate.profile.contentCapacity).toBeGreaterThan(4 * 1024 * 1024)
        expect(candidate.rows.some(({bytes}) => bytes.length > 10000)).toBe(true)
    })

    test.each(['"bad\\q"', '"bad\\u00xz"', '"raw\nline"', '"unterminated', 'null', 'true', '42', '[]'])('retains baseline handling for invalid or non-string leaf %j', async (token) => {
        const content = glossary([token], false)
        const banks = [`[${row(content)}]`, '[]']
        if (token === 'null' || token === 'true' || token === '42' || token === '[]') {
            const baseline = await parse(banks, {experimentalCompactGlossaryLists: false})
            const candidate = await parse(banks, {experimentalCompactGlossaryLists: true})
            expect(candidate.rows).toEqual(baseline.rows)
            expect(candidate.rows[0].bytes[3]).toBe(0x36)
        } else {
            for (const enabled of [false, true]) {
                await expect(parse(banks, {experimentalCompactGlossaryLists: enabled})).rejects.toThrow()
            }
        }
    })
})
