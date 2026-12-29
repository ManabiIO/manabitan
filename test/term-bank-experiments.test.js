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
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {Worker} from 'node:worker_threads'
import {createHash} from 'node:crypto'
import {crc32, deflateRawSync} from 'node:zlib'
import {afterAll, beforeAll, describe, expect, test, vi} from 'vitest'
import {V9_FLAG_COMPACT_KANA_KEYS, V9_FLAG_DELTA_PLANES} from '../ext/js/dictionary/term-lookup-index.js'
import {snapshotTermBankExperiments, getTermBankExperimentMask} from '../ext/js/dictionary/term-bank-experiments.js'
import {
    consumeLastTermBankWasmParseProfile,
    inflateCompressedTermBankSourcesWasm,
    parseTermBankWithWasmColumnChunks,
    copyWasmBackedColumnChunk,
    withColumnarContentBlocksNative,
} from '../ext/js/dictionary/term-bank-wasm-parser.js'

/** @typedef {import('dictionary-importer').ImportExperiments} Experiments */
/** @typedef {Parameters<Parameters<typeof parseTermBankWithWasmColumnChunks>[2]>[0]} Chunk */
/** @typedef {{expression: number[], reading: number[], score: number, sequence: number, readingEqualsExpression: number, content: {length: number, sha256: string}, hashes: number[], media: Array<{expression: string, reading: string, glossary: string, content: {length: number, sha256: string}}>}} SnapshotRow */
const encoder = new TextEncoder()
const nativeFetch = globalThis.fetch
const flagNames = /** @type {Array<keyof Experiments>} */ ([
    'experimentalTermBankSpans',
    'experimentalNativeEscapedKeys',
    'experimentalValidatedGlossaryReuse',
    'experimentalFusedSingleBank',
    'experimentalGlobalExactContentReuse',
    'experimentalFastGlossaryNormalization',
])
/**
 * @param {number} mask
 * @returns {Experiments}
 */
function flags(mask) {
    return snapshotTermBankExperiments(Object.fromEntries(flagNames.map((key, i) => [key, (mask & (1 << i)) !== 0])))
}

/**
 * @param {string|Uint8Array} source
 * @param {0|8} method
 * @returns {{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number}}
 */
function compressed(source, method) {
    const decoded = typeof source === 'string' ? encoder.encode(source) : source
    const bytes = method === 8 ? Uint8Array.from(deflateRawSync(decoded)) : Uint8Array.from(decoded)
    return {bytes, compressionMethod: method, compressedSize: bytes.length, uncompressedSize: decoded.length, signature: crc32(decoded)}
}

/**
 * @param {Chunk} chunk
 * @returns {SnapshotRow[]}
 */
function snapshotChunk(chunk) {
    const plan = chunk.termRecordPreinternedPlan
    const offsets = plan.stringOffsets ?? new Uint32Array(plan.stringLengths.length)
    if (!(plan.stringOffsets instanceof Uint32Array)) {
        let offset = 0
        for (let i = 0; i < offsets.length; ++i) {
            offsets[i] = offset
            offset += plan.stringLengths[i]
        }
        if (offset !== plan.stringsBuffer.length) { throw new Error('Invalid packed key plan') }
    }
    /**
     * @param {number} index
     * @returns {number[]}
     */
    const key = (index) => [...plan.stringsBuffer.subarray(offsets[index], offsets[index] + plan.stringLengths[index])]
    return Array.from({length: chunk.rowCount}, (_, i) => {
        let content = chunk.contentBytesList[i]
        let hashes = [chunk.contentHash1List[i], chunk.contentHash2List[i]]
        if (chunk.contentBytesBuffer instanceof Uint8Array && chunk.contentMetaList instanceof Uint32Array) {
            const meta = chunk.contentMetaList
            const start = meta[i * 4] + (chunk.contentBytesBaseOffset ?? 0)
            if (start < 0 || meta[i * 4 + 1] > chunk.contentBytesBuffer.length - start) { throw new Error('Content span out of bounds') }
            content = chunk.contentBytesBuffer.subarray(start, start + meta[i * 4 + 1])
            hashes = [meta[i * 4 + 2], meta[i * 4 + 3]]
        }
        return {expression: key(plan.expressionIndexes[i]),
            reading: key(plan.readingIndexes[i]),
            score: chunk.scoreList[i],
            sequence: chunk.sequenceList[i],
            readingEqualsExpression: chunk.readingEqualsExpressionList[i],
            content: {length: content.length, sha256: createHash('sha256').update(content).digest('hex')},
            hashes,
            media: chunk.mediaRows.filter((row) => row.index === i).map(({row}) => ({
                expression: row.expression,
                reading: row.reading,
                glossary: row.glossaryJson,
                content: {length: row.termEntryContentBytes.length, sha256: createHash('sha256').update(row.termEntryContentBytes).digest('hex')},
            }))}
    })
}

/**
 * @param {Array<string|Uint8Array>} banks
 * @param {Experiments} [experiments]
 * @param {boolean} [preload]
 * @param {boolean} [singleChunk]
 * @param {number} [version]
 * @param {boolean} [validateGlossaryTypes]
 * @returns {Promise<{rows: SnapshotRow[], profile: NonNullable<ReturnType<typeof consumeLastTermBankWasmParseProfile>>}>}
 */
async function parse(banks, experiments = {}, preload = false, singleChunk = true, version = 3, validateGlossaryTypes = false) {
    const preloadedSource = preload ?
await inflateCompressedTermBankSourcesWasm(banks.map((bank, i) => compressed(bank, i % 2 === 0 ? 8 : 0)), experiments) :
undefined
    /** @type {ReturnType<typeof snapshotChunk>} */
    const rows = []
    await parseTermBankWithWasmColumnChunks(
        preloadedSource ? new Uint8Array(0) : banks.map((bank) => (typeof bank === 'string' ? encoder.encode(bank) : bank)),
        version,
        (chunk) => { rows.push(...snapshotChunk(chunk)) },
        7,
        {...experiments,
            preloadedSource,
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            mediaHintFastScan: true,
            validateGlossaryTypes,
            singleChunk,
            prepareLookupIndexes: false},
    )
    const profile = consumeLastTermBankWasmParseProfile()
    if (profile === null) { throw new Error('Missing parser profile') }
    return {rows, profile}
}

/**
 * @param {string} expression
 * @param {unknown} [glossary]
 * @returns {unknown[]}
 */
function row(expression, glossary = ['shared definition']) {
    return [expression, '', 'noun', '', 2, glossary, 7, 'common']
}
/**
 * @param {string} token
 * @returns {string}
 */
function escapedBank(token) {
    return `[[${token},"","noun","",2,["shared definition"],7,"common"]]`
}

beforeAll(() => {
    vi.stubGlobal('fetch', async (/** @type {RequestInfo|URL} */ input) => {
        const url = input instanceof URL ? input : new URL(String(input))
        if (url.protocol === 'file:') { return new Response(await readFile(url)) }
        return await nativeFetch(input)
    })
})
afterAll(() => { vi.unstubAllGlobals() })

describe('term-bank experiment defaults', () => {
    test('snapshots exact booleans and freezes them without mutating the caller', () => {
        const input = {experimentalTermBankSpans: true}
        const snap = snapshotTermBankExperiments(input)
        input.experimentalTermBankSpans = false
        expect(snap).toEqual(flags(5))
        expect(Object.isFrozen(snap)).toBe(true)
        expect(snapshotTermBankExperiments()).toEqual(flags(4))
        expect(snapshotTermBankExperiments({experimentalValidatedGlossaryReuse: false}).experimentalValidatedGlossaryReuse).toBe(false)
        expect(getTermBankExperimentMask(flags(63))).toBe(31)
        expect(snapshotTermBankExperiments(/** @type {Experiments} */ (/** @type {unknown} */ ({experimentalTermBankSpans: 'true'})))).toEqual(flags(4))
    })

    const glossary = [{type: 'structured-content', content: [{tag: 'span', content: '日本語'}, {tag: 'ruby', content: '読み'}]}]
    const banks = [
        JSON.stringify([row('猫', glossary), row('犬'), row('empty', [])]),
        ' \n[]\t',
        JSON.stringify([row('鳥', glossary), row('魚'), row('media', [{type: 'image', path: 'test.png'}])]),
        '[]',
        JSON.stringify([row('text', [{type: 'text', text: '  a\n b  '}]), row('猫', glossary)]),
    ]
    test.each(Array.from({length: 64}, (_, i) => i))('all flag combinations preserve row content/hash/key order: %i', async (mask) => {
        const baseline = await parse(banks)
        for (const preload of [false, true]) {
            const result = await parse(banks, flags(mask), preload)
            expect(result.rows).toEqual(baseline.rows)
            expect(result.profile.experiments).toEqual(flags(mask))
            expect(result.profile.bankSpanCount).toBe(banks.length)
            expect(result.profile.fusedParseAttempts).toBe(1)
            expect(result.profile.fusedParseFallbacks).toBe(0)
            expect(result.profile.maxWasmHeapBytes).toBeGreaterThan(0)
        }
    })

    test.each([false, true])('preserves dedup/content offsets across chunk boundaries and growth: preload=%s', async (preload) => {
        const large = Array.from({length: 170}, (_, i) => row(`key-${i}`, [String(i) + 'x'.repeat(50000)]))
        const sources = [JSON.stringify(large), JSON.stringify(large.slice(0, 15))]
        const baseline = await parse(sources, {}, preload, false)
        const candidate = await parse(sources, flags(15), preload, false)
        expect(candidate.rows).toEqual(baseline.rows)
        expect(candidate.profile.contentCapacity).toBeGreaterThan(4 * 1024 * 1024)
    })

    test('single-bank fusion executes only when enabled and does not leak to the next parse', async () => {
        const sources = [JSON.stringify(Array.from({length: 20}, (_, i) => row(`key-${i}`)))]
        const baseline = await parse(sources)
        const candidate = await parse(sources, {experimentalFusedSingleBank: true})
        expect(candidate.rows).toEqual(baseline.rows)
        expect(baseline.profile.fusedParseAttempts).toBe(0)
        expect(candidate.profile.fusedParseAttempts).toBe(1)
        expect(candidate.profile.fusedSingleBankGroups).toBe(1)
        const again = await parse(sources)
        expect(again.profile.experiments).toEqual(flags(4))
        expect(again.profile.fusedParseAttempts).toBe(0)
        expect(again.rows).toEqual(baseline.rows)
    })


    test('group-wide exact content reuse skips encoding for distant repeats', async () => {
        const repeatedGlossary = [{type: 'text', text: '  repeated text  '}, 'tail']
        const rows = [row('first', repeatedGlossary)]
        for (let i = 0; i < 12; ++i) { rows.push(row(`unique-${i}`, [`definition-${i}`])) }
        rows.push(row('last', repeatedGlossary))
        const sources = [JSON.stringify(rows), '[]']
        const baseline = await parse(sources)
        const result = await parse(sources, {experimentalGlobalExactContentReuse: true})
        expect(result.rows).toEqual(baseline.rows)
        expect(result.profile.globalExactContentReuseCount).toBe(1)
        expect(result.profile.recentContentDedupHitCount).toBeGreaterThanOrEqual(1)
    })

    test('group-wide exact content reuse does not reuse same-shaped unique content', async () => {
        const rows = Array.from({length: 64}, (_, i) => row(`key-${i}`, [`${String(i).padStart(4, '0')}-${'x'.repeat(80)}-${i}`]))
        const sources = [JSON.stringify(rows.slice(0, 32)), JSON.stringify(rows.slice(32))]
        const baseline = await parse(sources)
        const result = await parse(sources, {experimentalGlobalExactContentReuse: true})
        expect(result.rows).toEqual(baseline.rows)
        expect(result.profile.globalExactContentReuseCount).toBe(0)
    })

    test('fast glossary normalization preserves bytes and falls back on general structured content', async () => {
        const fastGlossary = [{type: 'text', text: '  alpha\n beta  '}, 'literal', 7, true, null]
        const nestedGlossary = [{type: 'structured-content', content: [{tag: 'span', content: [{type: 'text', text: 'nested'}]}]}]
        const sources = [JSON.stringify([row('fast', fastGlossary), row('nested', nestedGlossary)]), '[]']
        const baseline = await parse(sources)
        const result = await parse(sources, {experimentalFastGlossaryNormalization: true})
        expect(result.rows).toEqual(baseline.rows)
        expect(result.profile.fastGlossaryNormalizationCount).toBeGreaterThan(0)
        expect(result.profile.fastGlossaryNormalizationFallbackCount).toBeGreaterThan(0)
    })

    test('all-empty span groups have no rows', async () => {
        for (const preload of [false, true]) {
            const result = await parse(['[]', '\n [ ] \r', '[]'], flags(15), preload)
            expect(result.rows).toEqual([])
            expect(result.profile.bankSpanCount).toBe(3)
        }
    })

    test('capacity fallback owns input before reset and still parses spans', async () => {
        const sources = [JSON.stringify(Array.from({length: 20001}, (_, i) => row(`a-${i}`))), JSON.stringify([row('last')])]
        const baseline = await parse(sources)
        const result = await parse(sources, flags(15), true)
        expect(result.rows).toEqual(baseline.rows)
        expect(result.profile.fusedParseFallbacks).toBe(1)
        expect(result.profile.discardedFusedRows).toBe(20000)
        expect(result.profile.bankSpanCount).toBe(2)
        expect(result.profile.parseBankMs).toBeGreaterThanOrEqual(result.profile.discardedFusedParseMs ?? 0)
    })
})

describe('native exceptional keys', () => {
    const tokens = [
        String.raw`"\u65e5本語"`,
        String.raw`"a\"b"`,
        String.raw`"a\\b"`,
        String.raw`"a\/b"`,
        String.raw`"\b\f\n\r\t"`,
        String.raw`"\u0000\u001f"`,
        String.raw`"\uD83D\uDE42"`,
        String.raw`"\uD800"`,
        String.raw`"\uDC00"`,
        String.raw`"\uD800\uD800\uDC00"`,
        String.raw`"\uDBFF\uDFFF"`,
        String.raw`"\uD800x\uDC00"`,
        String.raw`"é\u0080\u07ff\u0800"`,
        '"\ufeff\\u65e5"',
        String.raw`"\uFEFF日本"`,
        String.raw`"\udbff\udfff\uFFFF"`,
    ]
    test.each(tokens)('matches the JSON.parse/TextEncoder fallback: %s', async (token) => {
        const sources = [JSON.stringify([row('literal')]), escapedBank(token)]
        const baseline = await parse(sources)
        const result = await parse(sources, flags(15), true)
        expect(result.rows).toEqual(baseline.rows)
        expect(result.rows[1].expression).toEqual([...encoder.encode(/** @type {string} */ (JSON.parse(token)))])
        expect(baseline.profile.fusedParseFallbacks).toBe(1)
        expect(result.profile.fusedParseFallbacks).toBe(0)
        expect(result.profile.escapedKeyDecodeCount).toBe(1)
    })

    test('interns equivalent literal/escaped keys with canonical hashes and preserves readings', async () => {
        const sources = [
            '[["日","\\u65e5","","",1,[],1,""],["\\u65e5","日","","",2,[],2,""]]',
            '[["日","日","","",3,[],3,""],["\\u65e5","","","",4,[],4,""]]',
        ]
        expect((await parse(sources, flags(15), true)).rows).toEqual((await parse(sources)).rows)
    })

    test.each([0xff, 0xc0, 0x80, 0xed, 0xf5])('invalid raw UTF-8 retains the replacement-decoder fallback: %i', async (byte) => {
        const bad = encoder.encode(escapedBank(String.raw`"x\n"`))
        bad[3] = byte
        const sources = [JSON.stringify([row('ordinary')]), bad]
        const baseline = await parse(sources)
        const result = await parse(sources, flags(15), true)
        expect(result.rows).toEqual(baseline.rows)
        expect(result.profile.fusedParseFallbacks).toBe(1)
    })

    test('native exceptional keys reach the existing 65534-byte limit', async () => {
        const token = `"${'x'.repeat(65533)}\\u0061"`
        const sources = [escapedBank(token), '[]']
        const baseline = await parse(sources)
        const result = await parse(sources, flags(15), true)
        expect(result.rows).toEqual(baseline.rows)
        expect(result.rows[0].expression.length).toBe(65534)
        expect(result.profile.fusedParseFallbacks).toBe(0)
    })

    test('exhausted native key arena falls back without overwriting earlier interned keys', async () => {
        const tokens = Array.from({length: 24}, (_, i) => `"${i}-${'x'.repeat(65520)}\\u0061"`)
        const bank = `[${tokens.map((token) => escapedBank(token).slice(1, -1)).join(',')}]`
        const sources = [bank, '[]']
        const baseline = await parse(sources)
        const result = await parse(sources, flags(15), true)
        expect(result.rows).toEqual(baseline.rows)
        expect(result.profile.fusedParseFallbacks).toBe(1)
        expect(result.profile.discardedFusedRows).toBeGreaterThan(0)
    })

    test('records early and late failed work without losing first-attempt accounting', async () => {
        for (const last of [false, true]) {
            const ordinary = Array.from({length: 64}, (_, i) => row(`key-${i}`))
            const sources = last ? [JSON.stringify(ordinary), escapedBank(String.raw`"\u65e5"`)] : [escapedBank(String.raw`"\u65e5"`), JSON.stringify(ordinary)]
            const baseline = await parse(sources)
            const result = await parse(sources, {experimentalNativeEscapedKeys: true})
            expect(result.rows).toEqual(baseline.rows)
            expect(baseline.profile.fusedParseFallbacks).toBe(1)
            expect(baseline.profile.discardedFusedRows).toBe(last ? 64 : 0)
            expect(result.profile.fusedParseFallbacks).toBe(0)
        }
    })
})

describe('span boundaries and validated glossary witnesses', () => {
    test('rejects the production-default cross-bank row splice for direct and preloaded sources', async () => {
        const banks = ['[["abc]', '[def","","","",0,[],1,""]]']
        expect(() => JSON.parse(banks[0])).toThrow()
        expect(() => JSON.parse(banks[1])).toThrow()
        expect(JSON.parse(`[${banks.map((s) => s.slice(1, -1)).join(',')}]`)).toEqual([['abc,def', '', '', '', 0, [], 1, '']])
        const configurations = [
            {},
            {experimentalTermBankSpans: false},
            {experimentalSkipFusedParse: true},
            {experimentalNativeEscapedKeys: true},
        ]
        for (const experiments of configurations) {
            for (const preload of [false, true]) {
                await expect(parse(banks, experiments, preload)).rejects.toThrow()
            }
        }
    })

    test.each([
        [1, '[ ["old', 'name","","noun","",0,"gloss"] ]'],
        [3, '[ ["abc]', '[def","","","",0,[],1,""]]'],
    ])('keeps the bank boundary for dictionary format %i', async (version, firstBank, secondBank) => {
        const banks = [firstBank, secondBank]
        for (const preload of [false, true]) {
            await expect(parse(banks, {experimentalTermBankSpans: false}, preload, true, version)).rejects.toThrow(/(?:term-bank|JSON array|source failed validation)/i)
        }
    })

    test.each([
        ['["open', 'tail"]'],
        ['["bad\\', '[u0061","","","",0,[],1,""]]'],
        ['[["nested","","","",0,[]', ',1,""]]'],
        ['["x",]', '[]'],
        ['["\\q"]', '[]'],
        ['["x"]junk', '[]'],
    ])('rejects malformed logical banks independently: %j', async (firstBank, secondBank) => {
        const banks = [firstBank, secondBank]
        for (const preload of [false, true]) {
            await expect(parse(banks, {experimentalTermBankSpans: false}, preload)).rejects.toThrow(/(?:term-bank|JSON array|source failed validation)/i)
        }
    })

    test('accepts empty banks around healthy rows with identical row identity and content', async () => {
        const banks = ['[]', '[ ]', JSON.stringify([row('kept', ['definition', {type: 'image', path: 'asset.png'}])]), '[]']
        const direct = await parse(banks, {experimentalTermBankSpans: false})
        const preloaded = await parse(banks, {experimentalTermBankSpans: false}, true)
        expect(preloaded.rows).toEqual(direct.rows)
        expect(direct.rows).toHaveLength(1)
        expect(direct.rows[0]).toMatchObject({expression: [...encoder.encode('kept')], sequence: 7})
        expect(direct.rows[0].media).toHaveLength(1)
    })

    test.each([false, true])('never splices a malformed row across banks, including fallback: %s', async (escaped) => {
        const key = escaped ? String.raw`"\u0078"` : '"x"'
        // Removing wrappers and inserting a comma manufactures a valid row.
        const banks = [`[[${key},"","","",0,[]]`, '[1,""]]']
        expect(JSON.parse(`[${banks.map((s) => s.slice(1, -1)).join(',')}]`)).toHaveLength(1)
        for (const preload of [false, true]) {
            await expect(parse(banks, {experimentalTermBankSpans: true}, preload)).rejects.toThrow()
        }
    })

    test.each(['[1,]', '{"a":}', '["\\q"]', '["\\u12xz"]', '["unterminated]', '{"a":[1,2]', '[01]'])('rejects malformed glossaries after active admission: %s', async (bad) => {
        const repeated = JSON.stringify(Array.from({length: 6}, (_, i) => row(`same-${i}`, [{a: [1, 2]}])))
        const candidate = parse([repeated, `[["next","","","",0,${bad},1,""]]`, JSON.stringify([row('readable-next-bank')])], flags(15), true)
        await expect(candidate).rejects.toThrow()
    })

    test.each([13, 28, 44, 71, 1008])('rejects an unsampled same-length glossary mismatch at offset %i', async (mismatchOffset) => {
        const text = 'x'.repeat(1024)
        const altered = text.slice(0, mismatchOffset) + 'y' + text.slice(mismatchOffset + 1)
        const sources = [JSON.stringify([
            ...Array.from({length: 6}, (_, i) => row(`duplicate-${i}`, [text])),
            row('near-miss', [altered]),
        ])]
        const base = await parse(sources)
        const result = await parse(sources, flags(15), true)
        expect(result.rows).toEqual(base.rows)
        expect(result.rows[0].content).not.toEqual(result.rows.at(-1)?.content)
        expect(result.profile.validatedGlossaryReuseCount).toBeGreaterThan(0)
        expect(result.profile.validatedGlossaryReuseCount).toBeLessThan(6)
    })

    test.each([null, 42])('preserves validated variant tails across banks with sequence %s', async (sequence) => {
        const glossary = [{type: 'structured-content', content: 'shared'.repeat(90)}, {type: 'image', path: 'a.png'}]
        const tail = ['n', 'v1', -37, glossary, sequence, 'tag']
        const banks = [
            JSON.stringify([['甲', '', ...tail]]),
            JSON.stringify([
                ['長い表記', 'ながい', ...tail],
                ['短', 'みじかい', ...tail],
                ['別', '', 'n', 'v1', -38, glossary, sequence, 'tag'],
                ['異', '', 'n', 'v1', -38, glossary, 43, 'tag'],
                ['末', '', 'n', 'v1', -38, glossary, 43, 'end'],
            ]),
        ]
        const plain = await parse(banks, {experimentalValidatedGlossaryReuse: false}, true, true, 3, true)
        const fused = await parse(banks, {}, true, true, 3, true)
        expect(fused.profile.fusedParseFallbacks).toBe(0)
        expect(fused.profile.validatedGlossaryReuseCount).toBeGreaterThanOrEqual(2)
        expect(fused.rows).toEqual(plain.rows)
        const broken = banks[1].slice(0, -3)
        await expect(parse([banks[0], broken], {}, true, true, 3, true)).rejects.toThrow()
    })

    test('checks every byte across overlapping variant tail vectors', async () => {
        /** @type {unknown[][]} */
        const rows = []
        for (const size of [191, 192, 193, 255, 256, 257]) {
            const text = 'x'.repeat(size)
            for (const offset of [0, 1, 63, 64, size - 65, size - 64, size - 1]) {
                const changed = `${text.slice(0, offset)}y${text.slice(offset + 1)}`
                for (const value of [text, text, changed]) {
                    rows.push([String(rows.length), '', 'n', '', 0, [value], 9, 'tag'])
                }
            }
        }
        const banks = [JSON.stringify(rows.slice(0, 1)), JSON.stringify(rows.slice(1))]
        const plain = await parse(banks, {experimentalValidatedGlossaryReuse: false}, true, true, 3, true)
        const fused = await parse(banks, {}, true, true, 3, true)
        expect(fused.profile.fusedParseFallbacks).toBe(0)
        expect(fused.profile.validatedGlossaryReuseCount).toBeGreaterThanOrEqual(rows.length / 3)
        expect(fused.rows).toEqual(plain.rows)
    })

    test('active glossary reuse does not collapse rule or tag differences', async () => {
        const glossary = [{type: 'structured-content', content: [{tag: 'span', content: 'shared'}]}]
        const prelude = Array.from({length: 6}, (_, i) => row(`same-${i}`, glossary))
        const a = row('a', glossary)
        const b = row('b', glossary)
        b[2] = 'other-tag'
        b[3] = 'v5'
        b[7] = 'different-term-tag'
        const sources = [JSON.stringify([...prelude, a, b])]
        const result = await parse(sources, flags(15), true)
        expect(result.rows).toEqual((await parse(sources)).rows)
        expect(result.rows.at(-2)?.content).not.toEqual(result.rows.at(-1)?.content)
        expect(result.profile.validatedGlossaryReuseCount).toBeGreaterThan(0)
    })

    test('reuses a bounded structured glossary across a written-form separator with exact equality', async () => {
        const glossary = [{type: 'structured-content', content: [{tag: 'ul', content: {tag: 'li', content: 'definition '.repeat(12)}}]}]
        const first = row('interleaved-first', glossary)
        const separator = row('written-form', ['written form'])
        const last = row('interleaved-last', glossary)
        last[2] = 'other-definition-tag'
        last[3] = 'v5'
        last[7] = 'other-term-tag'
        const sources = [JSON.stringify([first, separator]), JSON.stringify([last])]
        const baseline = await parse(sources, {experimentalValidatedGlossaryReuse: false}, true)
        const candidate = await parse(sources, flags(4), true)
        expect(candidate.rows).toEqual(baseline.rows)
        expect(candidate.profile.validatedGlossaryReuseCount ?? 0).toBeGreaterThan(baseline.profile.validatedGlossaryReuseCount ?? 0)
        expect(candidate.profile.fusedParseAttempts).toBeGreaterThan(0)
        expect(candidate.profile.fusedParseFallbacks).toBe(0)
    })

    test('rejects malformed input immediately after an interleaved glossary witness', async () => {
        const glossary = [{type: 'structured-content', content: [{tag: 'span', content: 'definition '.repeat(12)}]}]
        const malformed = `[ ["last","","noun","",2,${JSON.stringify(glossary)}x,7,"common"] ]`
        const sources = [JSON.stringify([row('first', glossary), row('written-form', ['separator'])]), malformed]
        await expect(parse(sources, flags(4), true)).rejects.toThrow()
    })

    test('bounds interleaved glossary reuse by source lengths and rejects a changed definition', async () => {
        const small = [{type: 'structured-content', content: [{tag: 'span', content: 'definition '.repeat(12)}]}]
        const changed = [{type: 'structured-content', content: [{tag: 'span', content: 'definition '.repeat(11) + 'different'}]}]
        /**
         * @param {unknown} glossary
         * @param {unknown} separator
         * @returns {string[]}
         */
        const makeSources = (glossary, separator) => [JSON.stringify([row('first', glossary), row('separator', separator)]), JSON.stringify([row('last', glossary)])]
        const changedSources = makeSources(small, ['short'])
        changedSources[1] = changedSources[1].replace(JSON.stringify(small), JSON.stringify(changed))
        for (const sources of [
            makeSources(small, ['x'.repeat(600)]),
            makeSources([{type: 'structured-content', content: [{tag: 'span', content: 'oversized '.repeat(500)}]}], ['short']),
            changedSources,
        ]) {
            const baseline = await parse(sources, {experimentalValidatedGlossaryReuse: false}, true)
            const candidate = await parse(sources, flags(4), true)
            expect(candidate.rows).toEqual(baseline.rows)
            expect(candidate.profile.validatedGlossaryReuseCount).toBe(baseline.profile.validatedGlossaryReuseCount)
            expect(candidate.profile.fusedParseAttempts).toBeGreaterThan(0)
            expect(candidate.profile.fusedParseFallbacks).toBe(0)
        }
    })

    test('preserves media and text glossary outputs when interleaved reuse applies', async () => {
        for (const glossary of [
            [{type: 'image', path: `interleaved-${'x'.repeat(128)}.webp`}],
            [{type: 'text', text: `spoken ${'x'.repeat(128)}`}],
        ]) {
            const sources = [
                JSON.stringify([row('first', glossary), row('written-form', ['separator'])]),
                JSON.stringify([row('last', glossary)]),
            ]
            const baseline = await parse(sources, {experimentalValidatedGlossaryReuse: false}, true)
            const candidate = await parse(sources, flags(4), true)
            expect(candidate.rows).toEqual(baseline.rows)
            expect(candidate.profile.validatedGlossaryReuseCount ?? 0).toBeGreaterThan(baseline.profile.validatedGlossaryReuseCount ?? 0)
            expect(candidate.profile.fusedParseAttempts).toBeGreaterThan(0)
            expect(candidate.profile.fusedParseFallbacks).toBe(0)
        }
    })

    test('bounds failed probes and admits again after a later dense duplicate run', async () => {
        /**
         * @param {string} prefix
         * @param {unknown} glossary
         * @param {number} count
         * @returns {unknown[]}
         */
        const repeated = (prefix, glossary, count) => Array.from({length: count}, (_, i) => row(`${prefix}-${i}`, glossary))
        const rows = [
            ...repeated('initial', ['base'], 6),
            ...Array.from({length: 4}, (_, i) => row(`miss-${i}`, [`miss-${i}`])),
            ...repeated('late', ['late'], 6),
        ]
        const sources = [JSON.stringify(rows)]
        const baseline = await parse(sources, {experimentalValidatedGlossaryReuse: false}, true)
        const candidate = await parse(sources, flags(15), true)
        expect(candidate.rows).toEqual(baseline.rows)
        // Each six-row duplicate run admits only its final row.
        expect(candidate.profile.validatedGlossaryReuseCount).toBe(2)
        expect(candidate.profile.fusedParseFallbacks).toBe(0)
    })

    test.each([
        [{type: 'image', path: 'test.png'}],
        [{type: 'text', text: '  line one\n line two  '}],
    ])('preserves active media and text glossary hints for %j', async (hint) => {
        const sources = [JSON.stringify(Array.from({length: 8}, (_, i) => row(`hint-${i}`, [hint])))]
        const baseline = await parse(sources, {experimentalValidatedGlossaryReuse: false}, true)
        const candidate = await parse(sources, flags(15), true)
        expect(candidate.rows).toEqual(baseline.rows)
        expect(candidate.rows.some((row) => row.media.length > 0)).toBe(hint.type === 'image')
        expect(candidate.profile.validatedGlossaryReuseCount).toBeGreaterThan(0)
        expect(candidate.profile.fusedParseFallbacks).toBe(0)
    })

    test('resets heap state after an admitted parse failure', async () => {
        const repeated = JSON.stringify(Array.from({length: 6}, (_, i) => row(`same-${i}`, [{a: [1, 2]}])))
        await expect(parse([repeated, '[["broken","","","",0,{"a":},1,""]]'], flags(15), true)).rejects.toThrow()
        const afterFailure = await parse([repeated], flags(15), true)
        const baseline = await parse([repeated], {experimentalValidatedGlossaryReuse: false}, true)
        expect(afterFailure.rows).toEqual(baseline.rows)
        expect(afterFailure.profile.validatedGlossaryReuseCount).toBeGreaterThan(0)
    })

    test.each([0, 8])('span source preparation keeps CRC, size, trailing-data and truncation validation: %i', async (method) => {
        const source = compressed(JSON.stringify([row('a')]), /** @type {0|8} */ (method))
        for (const modified of [
            {...source, signature: (source.signature ^ 1) >>> 0},
            {...source, uncompressedSize: source.uncompressedSize + 1},
            {...source, bytes: source.bytes.subarray(0, -1), compressedSize: source.compressedSize - 1},
            {...source, bytes: Uint8Array.from([...source.bytes, 0]), compressedSize: source.compressedSize + 1},
        ]) {
            await expect(inflateCompressedTermBankSourcesWasm([modified], {experimentalTermBankSpans: true})).rejects.toThrow()
        }
    })

    test('rejects overlapping and out-of-bounds span metadata without escaping the arena', async () => {
        for (const pair of [[0, 0xffffffff], [0xffffffff, 1], [0, 2]]) {
            const preloadedSource = await inflateCompressedTermBankSourcesWasm([
                compressed(JSON.stringify([row('a')]), 8), compressed(JSON.stringify([row('b')]), 8),
            ], {experimentalTermBankSpans: true})
            const spans = new Uint32Array(preloadedSource.wasm.memory.buffer, preloadedSource.bankSpansPtr, 4)
            spans[2] = pair[0]
            spans[3] = pair[1]
            await expect(parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, () => {}, 2048, {
                preloadedSource,
                experimentalTermBankSpans: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                computeContentHashes: true,
            })).rejects.toThrow()
        }
    })
})


describe('deterministic escaped-key differential', () => {
    test('4096 mixed UTF-16 keys match the independent JSON.parse/TextEncoder oracle', async () => {
        let seed = 0x651dcafe
        const next = () => {
            seed ^= seed << 13
            seed ^= seed >>> 17
            seed ^= seed << 5
            return seed >>> 0
        }
        const values = Array.from({length: 4096}, () => {
            let value = ''
            const length = next() % 24 + 1
            for (let i = 0; i < length; ++i) { value += String.fromCharCode(next() & 0xffff) }
            return value
        })
        const encoded = values.map((value) => {
            let token = '"'
            for (let i = 0; i < value.length; ++i) { token += `\\u${value.charCodeAt(i).toString(16).padStart(4, '0')}` }
            return `${token}"`
        })
        const source = `[${encoded.map((token) => `[${token},${token},"","",0,["shared"],1,""]`).join(',')}]`
        const baseline = await parse([source, '[]'])
        const candidate = await parse([source, '[]'], flags(15), true)
        expect(candidate.rows).toEqual(baseline.rows)
        expect(candidate.rows.map((value) => value.expression)).toEqual(values.map((value) => [...encoder.encode(value)]))
        expect(candidate.profile.fusedParseFallbacks).toBe(0)
        expect(candidate.profile.escapedKeyDecodeCount).toBeGreaterThan(0)
    })
})

/** @typedef {{type: string, id?: number, borrowsWorkerMemory?: boolean, chunk?: ReturnType<typeof import('../ext/js/dictionary/term-bank-wasm-parser.js').copyWasmBackedColumnChunk>, profile?: ReturnType<typeof consumeLastTermBankWasmParseProfile>, error?: unknown, transferObservation?: {count: number, uniqueCount: number, keyArenaOccurrences: number, keyBuffers: number, keyBuffersOutsideArena: number, previousBuffersDetached: boolean}}} WorkerReply */
/**
 * One request at a time, as required by the production parser worker's lease.
 * @param {Worker} worker
 * @param {unknown} request
 * @returns {Promise<WorkerReply>}
 */
function requestWorker(worker, request) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            reject(new Error('Parser worker timed out'))
        }, 10000)
        const cleanup = () => {
            clearTimeout(timer)
            worker.off('message', message)
            worker.off('error', error)
        }
        /** @param {WorkerReply} value */
        const message = (value) => {
            cleanup()
            resolve(value)
        }
        /** @param {Error} value */
        const error = (value) => {
            cleanup()
            reject(value)
        }
        worker.once('message', message)
        worker.once('error', error)
        if (request !== null) { worker.postMessage(request) }
    })
}

describe('actual parser worker flag propagation', () => {
    test.each([false, true])('projects a compressed media source with lookup routing=%s without reconstructing its glossary', async (prepareLookupRoute) => {
        const glossary = JSON.stringify([{type: 'structured-content', content: {tag: 'div', content: ['text'.repeat(1024), {tag: 'img', path: 'img/猫.webp'}]}}])
        const workerUrl = new URL('../ext/js/dictionary/term-bank-wasm-parser-worker.js', import.meta.url).href
        const bridge = `import {parentPort} from 'node:worker_threads'
            const parse = JSON.parse
            JSON.parse = (value, reviver) => {
                if (value === ${JSON.stringify(glossary)}) { throw new Error('Unexpected full glossary reconstruction') }
                return parse(value, reviver)
            }
            globalThis.self = {addEventListener: (_, fn) => parentPort.on('message', data => fn({data})),
                postMessage: (data, transfer) => parentPort.postMessage(data, transfer)}
            await import(${JSON.stringify(workerUrl)})
            parentPort.postMessage({type: 'loaded'})`
        const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bridge)}`))
        try {
            expect((await requestWorker(worker, null)).type).toBe('loaded')
            const module = await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)))
            expect((await requestWorker(worker, {type: 'initialize', module})).type).toBe('ready')
            let prior
            let snapshot
            for (const current of [glossary, '[{"type":"image","path":"later.png"}]']) {
                const payload = compressed(`[["画像","がぞう","","",0,${current},1,""]]`, 8)
                const reply = await requestWorker(worker, {type: 'parse',
                    id: 1,
                    version: 3,
                    sourceBuffers: [payload.bytes.buffer],
                    sourceMetadata: [payload],
                    options: {computeContentHashes: true,
                        emitContentSlab: true,
                        emitTokenBinaryContent: true,
                        mediaHintFastScan: true,
                        projectImagePaths: true,
                        validateGlossaryTypes: true,
                        ownContentBytes: true,
                        prepareLookupIndexes: true,
                        prepareLookupRoute}})
                expect(reply.type, JSON.stringify(reply.error)).toBe('result')
                expect(reply.chunk?.mediaRows).toHaveLength(0)
                expect(reply.chunk?.projectedMedia?.paths).toEqual(current === glossary ? ['img/猫.webp'] : ['later.png'])
                expect(reply.chunk?.projectedMedia?.rowIndexes).toEqual(new Uint32Array([0]))
                expect(reply.borrowsWorkerMemory).toBe(current === glossary)
                if (!reply.chunk) { throw new Error('Missing projected worker result') }
                expect(reply.chunk.preparedLookupIndexes?.size).toBeGreaterThan(0)
                for (const index of reply.chunk.preparedLookupIndexes?.values() ?? []) {
                    if (prepareLookupRoute) {
                        expect(index.routeFilter).toBeInstanceOf(Uint32Array)
                    } else {
                        expect(index.routeFilter).toBeUndefined()
                    }
                }
                if (prior) { expect(prior).toEqual(snapshot) }
                // The large source follows the current borrowed-content lease.
                // Only its owned metadata may survive a later parser request.
                const {contentBytesBuffer, ...metadata} = reply.chunk
                expect(contentBytesBuffer?.buffer instanceof SharedArrayBuffer).toBe(current === glossary)
                prior = metadata
                snapshot = structuredClone(metadata)
            }
        } finally { await worker.terminate() }
    })

    test('transfers projected media columns once and preserves them after another request', async () => {
        const workerUrl = new URL('../ext/js/dictionary/term-bank-wasm-parser-worker.js', import.meta.url).href
        const bridge = `import {parentPort} from 'node:worker_threads'
            let priorTransferred = []
            globalThis.self = {addEventListener: (_, fn) => parentPort.on('message', data => fn({data})),
                postMessage: (data, transfer = []) => {
                    if (data.type === 'result' && data.chunk) {
                        const arena = data.chunk.termRecordPreinternedPlan.stringsBuffer.buffer
                        const projected = data.chunk.projectedMedia
                        const keys = projected ? [projected.diagnosticKeys.bytes, projected.diagnosticKeys.spans,
                            projected.rowIndexes, projected.pathEnds] : []
                        data.transferObservation = {count: transfer.length, uniqueCount: new Set(transfer).size,
                            keyArenaOccurrences: transfer.filter(buffer => buffer === arena).length,
                            keyBuffers: new Set(keys.map(bytes => bytes.buffer)).size,
                            keyBuffersOutsideArena: keys.filter(bytes => bytes.buffer !== arena).length,
                            previousBuffersDetached: priorTransferred.every(view => view.byteLength === 0)}
                        parentPort.postMessage(data, transfer)
                        priorTransferred = keys
                        return
                    }
                    parentPort.postMessage(data, transfer)
                }}
            await import(${JSON.stringify(workerUrl)})
            parentPort.postMessage({type: 'loaded'})`
        const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bridge)}`))
        try {
            expect((await requestWorker(worker, null)).type).toBe('loaded')
            const module = await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)))
            expect((await requestWorker(worker, {type: 'initialize', module})).type).toBe('ready')
            const rows = Array.from({length: 32}, (_, index) => [
                index === 0 ? 'quoted"\ud800' : `head${index}`,
                index % 2 === 0 ? '' : `reading${index}`,
                '',
                '',
                index,
                [{type: 'image', path: `${index}.png`}],
                index,
                '',
            ])
            const options = {singleChunk: true,
                emitTermByteLists: false,
                computeContentHashes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                mediaHintFastScan: true,
                projectImagePaths: true,
                ownContentBytes: true,
                prepareLookupIndexes: true}
            const compressedSource = compressed(JSON.stringify(rows), 8)
            const reply = await requestWorker(worker, {type: 'parse',
                id: 1,
                version: 3,
                sourceBuffers: [compressedSource.bytes.buffer],
                sourceMetadata: [compressedSource],
                options})
            expect(reply.type, JSON.stringify(reply.error)).toBe('result')
            const {chunk, transferObservation} = reply
            if (!chunk || !transferObservation) { throw new Error('Missing copied worker result') }
            if (!chunk.projectedMedia) { throw new Error('Missing projected media columns') }
            expect(transferObservation.count).toBe(transferObservation.uniqueCount)
            expect(transferObservation.keyArenaOccurrences).toBe(1)
            expect(transferObservation.keyBuffers).toBe(4)
            expect(transferObservation.keyBuffersOutsideArena).toBe(4)
            expect(chunk.mediaRows).toHaveLength(0)
            expect(chunk.projectedMedia?.rowIndexes).toEqual(Uint32Array.from(rows.map((_, i) => i)))
            expect(chunk.projectedMedia?.paths).toEqual(rows.map((_, index) => `${index}.png`))
            expect(chunk.projectedMedia?.diagnosticKeys.decodedKeys?.get(0)).toBe('quoted"\ud800')
            const columns = chunk.projectedMedia && [
                chunk.projectedMedia.diagnosticKeys.bytes,
                chunk.projectedMedia.diagnosticKeys.spans,
                chunk.projectedMedia.rowIndexes,
                chunk.projectedMedia.pathEnds,
            ]
            if (!columns) { throw new Error('Missing projected media columns') }
            const snapshots = columns.map((view) => [...view])
            const projected = chunk.projectedMedia
            const paths = [...projected.paths]
            const next = await requestWorker(worker, {type: 'parse',
                id: 2,
                version: 3,
                sourceBuffers: [encoder.encode(JSON.stringify([row('replacement'.repeat(100), ['later'])])).buffer],
                options})
            expect(next.type, JSON.stringify(next.error)).toBe('result')
            if (!next.transferObservation) { throw new Error('Missing transfer observation') }
            expect(columns.map((view) => [...view])).toEqual(snapshots)
            expect(projected.paths).toEqual(paths)
            expect(next.transferObservation.previousBuffersDetached).toBe(true)
        } finally { await worker.terminate() }
    })

    test('projects exact image paths without losing the owned term content', async () => {
        const glossary = [{
            type: 'structured-content',
            content: [
                {tag: 'a', path: 'ignored.png', content: 'ordinary link'},
                {tag: 'img', path: 'img/猫.webp'},
            ],
        }]
        const sources = [JSON.stringify([row('猫', glossary)]), JSON.stringify([row('ordinary')])]
        await parseTermBankWithWasmColumnChunks(sources.map((source) => encoder.encode(source)), 3, (chunk) => {
            const baseline = copyWasmBackedColumnChunk(chunk)
            const projected = copyWasmBackedColumnChunk(chunk, false, true)
            expect(projected.mediaRows).toHaveLength(1)
            expect(projected.mediaRows[0].imagePaths).toEqual(['img/猫.webp'])
            expect(projected.mediaRows[0].row.glossaryJsonBytes).toBeUndefined()
            expect(projected.mediaRows[0].row.termEntryContentBytes).toHaveLength(0)
            expect(projected.mediaRows[0].row.expressionBytes).toEqual(baseline.mediaRows[0].row.expressionBytes)
            expect(projected.contentBytesBuffer).toEqual(baseline.contentBytesBuffer)
            expect(projected.contentMetaList).toEqual(baseline.contentMetaList)
        }, 2048, {computeContentHashes: true, emitContentSlab: true, emitTokenBinaryContent: true, mediaHintFastScan: true, singleChunk: true})
    })

    test.each([false, true])('preserves owned keys, lookup bytes and resets flags across requests: compressed=%s', async (preload) => {
        const workerUrl = new URL('../ext/js/dictionary/term-bank-wasm-parser-worker.js', import.meta.url).href
        const bridge = `import {parentPort} from 'node:worker_threads'
            globalThis.self = {addEventListener: (_, fn) => parentPort.on('message', data => fn({data})),
                postMessage: (data, transfer) => parentPort.postMessage(data, transfer)}
            await import(${JSON.stringify(workerUrl)})
            parentPort.postMessage({type: 'loaded'})`
        const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bridge)}`))
        try {
            expect((await requestWorker(worker, null)).type).toBe('loaded')
            const module = await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)))
            expect((await requestWorker(worker, {type: 'initialize', module})).type).toBe('ready')
            const source = `[${[escapedBank(String.raw`"\u65e5本"`).slice(1, -1), JSON.stringify(row('猫')), JSON.stringify(row('犬')), String.raw`["日","\u65e5","","",0,[],1,""]`].join(',')}]`
            const oracle = await parse([source])
            let previousOwnedKeys
            let previousOwnedKeysCopy
            /** @type {Uint8Array|undefined} */
            let previousOwnedContent
            /** @type {Uint8Array|undefined} */
            let previousOwnedContentCopy
            /** @type {Map<string, Uint8Array>|undefined} */
            let priorIndexes
            for (const mask of [15, 0, 15, 0]) {
                const payload = compressed(source, 8)
                const sourceBuffer = preload ? payload.bytes.buffer : encoder.encode(source).buffer
                const reply = await requestWorker(worker, {type: 'parse',
                    id: mask,
                    version: 3,
                    sourceBuffers: [sourceBuffer],
                    ...(preload ? {sourceMetadata: [payload]} : {}),
                    options: {...flags(mask),
                        computeContentHashes: true,
                        emitContentSlab: true,
                        emitTokenBinaryContent: true,
                        mediaHintFastScan: true,
                        projectImagePaths: mask === 15,
                        ownContentBytes: mask === 15,
                        prepareLookupIndexes: true}})
                expect(reply.type, JSON.stringify(reply.error)).toBe('result')
                const chunk = reply.chunk
                if (!chunk) { throw new Error('Missing worker chunk') }
                expect(snapshotChunk(chunk)).toEqual(oracle.rows)
                expect(reply.borrowsWorkerMemory).toBe(false)
                expect(chunk.contentBytesBuffer?.buffer).toBeInstanceOf(mask === 15 ? ArrayBuffer : SharedArrayBuffer)
                if (previousOwnedContent) { expect(previousOwnedContent).toEqual(previousOwnedContentCopy) }
                previousOwnedContent = chunk.contentBytesBuffer
                previousOwnedContentCopy = chunk.contentBytesBuffer?.slice()
                expect(reply.profile?.experiments).toEqual(flags(mask))
                expect(reply.profile?.sourceUncompressedBytes).toBe(payload.uncompressedSize)
                expect(reply.profile?.bankSpanCount).toBe(mask === 15 ? 1 : 0)
                expect(reply.profile?.fusedSingleBankGroups).toBe(mask === 15 ? 1 : 0)
                expect(reply.profile?.fusedParseFallbacks).toBe(0)
                if (previousOwnedKeys) { expect(previousOwnedKeys).toEqual(previousOwnedKeysCopy) }
                previousOwnedKeys = chunk.termRecordPreinternedPlan.stringsBuffer
                previousOwnedKeysCopy = Uint8Array.from(previousOwnedKeys)
                const indexes = new Map([...chunk.preparedLookupIndexes ?? []].map(([key, value]) => [key, value.bytes]))
                expect(indexes.size).toBeGreaterThan(0)
                if (priorIndexes) { expect(indexes).toEqual(priorIndexes) }
                priorIndexes = indexes
            }
        } finally { await worker.terminate() }
    })
})


describe('structured bank capacity', () => {
    const glossary = [{type: 'structured-content', content: {tag: 'div', content: 'x'.repeat(450)}}]
    const structuredRow = JSON.stringify(row('dense', glossary)).replace('"type":"structured-content"', '"type": "structured-content"')
    const sparseBank = ('[' + structuredRow + ']').padEnd(1024 * 1024, ' ')

    test('retains the smaller metadata slab for small structured banks', async () => {
        const {rows, profile} = await parse(new Array(4).fill(sparseBank), {}, true)
        expect(rows).toHaveLength(4)
        expect(profile.fusedParseAttempts).toBe(1)
        expect(profile.fusedParseFallbacks).toBe(0)
        expect(profile.metaCapacity).toBe(10_000)
    })

    test('keeps normal capacity for a dense structured bank in a mixed group', async () => {
        const denseBank = '[' + new Array(10_000).fill(structuredRow).join(',') + ']'
        expect(denseBank.length).toBeGreaterThan(5 * 1024 * 1024)
        const banks = [sparseBank, sparseBank, denseBank, sparseBank]
        const candidate = await parse(banks, {}, true)
        const fallback = await parse(banks, {experimentalSkipFusedParse: true}, true)
        expect(candidate.rows).toHaveLength(10_003)
        expect(candidate.profile.fusedParseAttempts).toBe(1)
        expect(candidate.profile.fusedParseFallbacks).toBe(0)
        expect(candidate.profile.metaCapacity).toBe(40_000)
        expect(candidate.rows).toEqual(fallback.rows)
    })
})


describe('full-buffer inflation', () => {
    test.each([false, true])('preserves exact keys, content, hints and hashes with spans=%s', async (experimentalTermBankSpans) => {
        const sources = [JSON.stringify([row('日本語', [{type: 'structured-content', content: {tag: 'div', content: 'long'.repeat(4096)}}])]), JSON.stringify([row('tail'), row('duplicate')])]
        const baseline = await parse(sources, {experimentalTermBankSpans})
        const inflated = await parse(sources, {experimentalTermBankSpans}, true)
        expect(inflated.rows).toEqual(baseline.rows)
    })
    test.each([false, true])('rejects corrupt compressed sources and recovers, spans=%s', async (experimentalTermBankSpans) => {
        const source = compressed(JSON.stringify([row('validated')]), 8)
        const flags = {experimentalTermBankSpans}
        await expect(inflateCompressedTermBankSourcesWasm([{...source, signature: (source.signature ^ 1) >>> 0}], flags)).rejects.toThrow()
        await expect(inflateCompressedTermBankSourcesWasm([{...source, bytes: source.bytes.subarray(0, -1), compressedSize: source.compressedSize - 1}], flags)).rejects.toThrow()
        await expect(inflateCompressedTermBankSourcesWasm([{...source, uncompressedSize: source.uncompressedSize - 1}], flags)).rejects.toThrow()
        const sources = [JSON.stringify([row('after failure')]), JSON.stringify([row('second bank')])]
        expect((await parse(sources, flags, true)).rows).toEqual((await parse(sources, flags)).rows)
    })
})

describe('explicit fused parser bypass', () => {
    test('defaults off and requires literal true', () => {
        expect(snapshotTermBankExperiments().experimentalSkipFusedParse).toBe(false)
        for (const value of [false, 0, 1, null, undefined, 'true', {}]) {
            const options = /** @type {Experiments} */ (/** @type {unknown} */ ({experimentalSkipFusedParse: value}))
            expect(snapshotTermBankExperiments(options).experimentalSkipFusedParse).toBe(false)
        }
        expect(snapshotTermBankExperiments({experimentalSkipFusedParse: true}).experimentalSkipFusedParse).toBe(true)
    })
    test.each([false, true])('bypasses fused work without changing rows, preload=%s', async (preload) => {
        for (const experimentalTermBankSpans of [false, true]) {
            const sources = [JSON.stringify([row('first'), row('second')]), JSON.stringify([row('last')])]
            const baseline = await parse(sources, {experimentalTermBankSpans}, preload)
            expect(baseline.profile.fusedParseAttempts).toBe(1)
            const candidate = await parse(sources, {experimentalSkipFusedParse: true, experimentalTermBankSpans}, preload)
            expect(candidate.profile.fusedParseAttempts).toBe(0)
            expect(candidate.rows).toEqual(baseline.rows)
        }
    })
    test.each([false, true])('still rejects invalid source and recovers, spans=%s', async (experimentalTermBankSpans) => {
        await expect(parse([JSON.stringify([row('first')]), '[[],,]'], {experimentalSkipFusedParse: true, experimentalTermBankSpans}, true)).rejects.toThrow()
        const sources = [JSON.stringify([row('safe')]), JSON.stringify([row('after failure')])]
        expect((await parse(sources, {experimentalSkipFusedParse: true, experimentalTermBankSpans}, true)).rows).toEqual((await parse(sources, {experimentalTermBankSpans}, true)).rows)
    })
})


describe('compression experiment admission', () => {
    test.each(['experimentalGenericSpanCompression'])('defaults on and preserves explicit opt-out: %s', (key) => {
        const name = /** @type {keyof Experiments} */ (key)
        expect(snapshotTermBankExperiments()[name]).toBe(true)
        expect(snapshotTermBankExperiments({[name]: undefined})[name]).toBe(true)
        for (const value of [false, 0, 1, null, 'true', {}]) {
            const options = /** @type {Experiments} */ (/** @type {unknown} */ ({[name]: value}))
            expect(snapshotTermBankExperiments(options)[name]).toBe(false)
        }
        expect(snapshotTermBankExperiments({[name]: true})[name]).toBe(true)
    })
})

describe('Wave 4A media diagnostic packing and SORTED_FC Zstd levels', () => {
    test('pack_media_diagnostic_keys matches JS diagnostic keys and uniform SORTED_FC uses level 2 keys and level 3 columns', async () => {
        const wasmBytes = await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))
        const module = await WebAssembly.compile(wasmBytes)
        const instance = await WebAssembly.instantiate(module, {env: {}})
        const exp = /** @type {{memory: WebAssembly.Memory, wasm_reset_heap: () => void, wasm_alloc: (n: number) => number, pack_media_diagnostic_keys: (...args: number[]) => number}} */ (instance.exports)
        exp.wasm_reset_heap()
        const keys = ['猫', 'ねこ', '犬']
        const keyBytes = keys.map((k) => encoder.encode(k))
        const totalKeyBytes = keyBytes.reduce((s, b) => s + b.byteLength, 0)
        const rowIdxPtr = exp.wasm_alloc(8)
        const exprIdxPtr = exp.wasm_alloc(12)
        const readIdxPtr = exp.wasm_alloc(12)
        const readEqPtr = exp.wasm_alloc(4)
        const strOffPtr = exp.wasm_alloc(12)
        const strLenPtr = exp.wasm_alloc(6)
        const strPtr = exp.wasm_alloc(totalKeyBytes)
        const outBytesPtr = exp.wasm_alloc(64)
        const outSpansPtr = exp.wasm_alloc(32)
        new Uint32Array(exp.memory.buffer, rowIdxPtr, 2).set([0, 2])
        new Uint32Array(exp.memory.buffer, exprIdxPtr, 3).set([0, 1, 2])
        new Uint32Array(exp.memory.buffer, readIdxPtr, 3).set([1, 1, 2])
        new Uint8Array(exp.memory.buffer, readEqPtr, 3).set([0, 1, 1])
        const strOff = new Uint32Array(exp.memory.buffer, strOffPtr, 3)
        const strLen = new Uint16Array(exp.memory.buffer, strLenPtr, 3)
        const strMem = new Uint8Array(exp.memory.buffer, strPtr, totalKeyBytes)
        let cursor = 0
        for (let i = 0; i < keyBytes.length; ++i) {
            strOff[i] = cursor
            strLen[i] = keyBytes[i].byteLength
            strMem.set(keyBytes[i], cursor)
            cursor += keyBytes[i].byteLength
        }
        const written = exp.pack_media_diagnostic_keys(
            rowIdxPtr,
            2,
            3,
            exprIdxPtr,
            readIdxPtr,
            readEqPtr,
            strOffPtr,
            strLenPtr,
            3,
            strPtr,
            totalKeyBytes,
            outBytesPtr,
            64,
            outSpansPtr,
        )
        const expectedLen = keyBytes[0].byteLength + keyBytes[1].byteLength + keyBytes[2].byteLength
        expect(written).toBe(expectedLen)
        const gotBytes = new Uint8Array(exp.memory.buffer, outBytesPtr, written)
        const expectedBytes = new Uint8Array(expectedLen)
        expectedBytes.set(keyBytes[0], 0)
        expectedBytes.set(keyBytes[1], keyBytes[0].byteLength)
        expectedBytes.set(keyBytes[2], keyBytes[0].byteLength + keyBytes[1].byteLength)
        expect(new Uint8Array(gotBytes)).toStrictEqual(expectedBytes)
        expect([...new Uint32Array(exp.memory.buffer, outSpansPtr, 8)]).toStrictEqual([
            0,
            keyBytes[0].byteLength,
            keyBytes[0].byteLength,
            keyBytes[1].byteLength,
            keyBytes[0].byteLength + keyBytes[1].byteLength,
            keyBytes[2].byteLength,
            keyBytes[0].byteLength + keyBytes[1].byteLength,
            keyBytes[2].byteLength,
        ])

        // Uniform-sequence SORTED_FC with high shared-prefix ratio compresses
        // key buckets separately from the interleaved columns.
        const {initializeTermContentZstd, compressTermContentZstd} = await import('../ext/js/dictionary/zstd-term-content.js')
        const {parseChecksummedPersistedTermLookupIndex} = await import('../ext/js/dictionary/term-lookup-index.js')
        await initializeTermContentZstd(void 0, {prewarmWorkers: false})
        const sharedPrefix = 'very-long-shared-character-prefix-for-sorted-fc-bucket-compression-0123456789abcdef-'
        const rowCount = 2400
        const rows = Array.from({length: rowCount}, (_, i) => [
            `${sharedPrefix}${String(i).padStart(4, '0')}`,
            `${sharedPrefix}r-${String(i).padStart(4, '0')}`,
            '',
            '',
            i % 10,
            ['gloss'],
            0,
            '',
        ])
        /** @type {number[]} */
        const seenLevels = []
        /** @type {Uint8Array|null} */
        let preparedBytes = null
        await parseTermBankWithWasmColumnChunks(
            [encoder.encode(JSON.stringify(rows))],
            3,
            (chunk) => {
                if (chunk.preparedLookupIndexes && chunk.preparedLookupIndexes.size > 0) {
                    const first = [...chunk.preparedLookupIndexes.values()][0]
                    preparedBytes = first.bytes
                }
            },
            rowCount,
            {
                singleChunk: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
                compactStorageTarget: false,
                compressLookupKeys: (content, dictName, level) => {
                    seenLevels.push(level ?? 1)
                    return compressTermContentZstd(content, dictName, level)
                },
            },
        )
        expect(preparedBytes).not.toBeNull()
        expect(seenLevels.length).toBeGreaterThanOrEqual(2)
        expect(seenLevels.slice(0, -1).every((level) => level === 2)).toBe(true)
        expect(seenLevels.at(-1)).toBe(3)
        const resolvedBytes = /** @type {Uint8Array|null} */ (preparedBytes)
        if (resolvedBytes !== null) {
            const dv = new DataView(resolvedBytes.buffer, resolvedBytes.byteOffset, resolvedBytes.byteLength)
            const v9Flags = dv.getUint32(40, true)
            expect(v9Flags & (128 | 256 | 512)).toBe(128 | 256 | 512)
            expect(v9Flags & V9_FLAG_DELTA_PLANES).toBe(0)
            const parsed = parseChecksummedPersistedTermLookupIndex(resolvedBytes)
            const decoder = new TextDecoder()
            /**
             * @param {number} keyId
             * @returns {string}
             */
            const decodeKey = (keyId) => decoder.decode(parsed.keyBytes.subarray(parsed.keyOffsets[keyId], parsed.keyOffsets[keyId + 1]))
            expect(parsed.expressionKeys.length).toBe(rowCount)
            expect(decodeKey(parsed.expressionKeys[0])).toBe(`${sharedPrefix}0000`)
            expect(decodeKey(parsed.expressionKeys[rowCount - 1])).toBe(`${sharedPrefix}${String(rowCount - 1).padStart(4, '0')}`)
            expect(decodeKey(parsed.readingKeys[0])).toBe(`${sharedPrefix}r-0000`)
            expect(decodeKey(parsed.readingKeys[rowCount - 1])).toBe(`${sharedPrefix}r-${String(rowCount - 1).padStart(4, '0')}`)
        }
    })
})

describe('Wave 4B compact SORTED_FC and retired-scratch spillover', () => {
    test('compact SORTED_FC uses fast compression for keys and delta planes and handles tail keys', async () => {
        const {initializeTermContentZstd, compressTermContentZstd} = await import('../ext/js/dictionary/zstd-term-content.js')
        const {parseChecksummedPersistedTermLookupIndex} = await import('../ext/js/dictionary/term-lookup-index.js')
        await initializeTermContentZstd(void 0, {prewarmWorkers: false})
        // Include 32-key prefix-collision runs (17..64) plus a short final key (< 8 B remaining).
        const rowCount = 3000
        const rows = Array.from({length: rowCount}, (_, i) => {
            if (i === rowCount - 1) {
                return ['zz', 'z', '', '', 0, ['gloss'], 9999, '']
            }
            const bucket = Math.floor(i / 32)
            const lane = i % 32
            const prefix = `compact-prefix-${String(bucket).padStart(3, '0')}-padding-segment-0123456789abcdef-`
            return [
                `${prefix}e-${String(lane).padStart(2, '0')}`,
                `${prefix}r-${String(lane).padStart(2, '0')}`,
                '',
                '',
                i % 7,
                ['gloss'],
                100 + (i % 50),
                '',
            ]
        })
        /** @type {number[]} */
        const seenLevels = []
        /** @type {Uint8Array|null} */
        let preparedBytes = null
        await parseTermBankWithWasmColumnChunks(
            [encoder.encode(JSON.stringify(rows))],
            3,
            (chunk) => {
                if (chunk.preparedLookupIndexes && chunk.preparedLookupIndexes.size > 0) {
                    const first = [...chunk.preparedLookupIndexes.values()][0]
                    preparedBytes = first.bytes
                }
            },
            rowCount,
            {
                singleChunk: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
                compactStorageTarget: true,
                compressLookupKeys: (content, dictName, level) => {
                    seenLevels.push(level ?? 1)
                    return compressTermContentZstd(content, dictName, level)
                },
            },
        )
        const resolvedBytes = /** @type {Uint8Array|null} */ (preparedBytes)
        expect(resolvedBytes).not.toBeNull()
        expect(seenLevels.length).toBeGreaterThanOrEqual(2)
        // Keys use level 2 on compactStorageTarget >= 192 KiB for faster SORTED_FC builds under JMdict's 10 MiB quota; delta planes use level 1.
        expect(seenLevels.slice(0, -1).every((level) => level === 2)).toBe(true)
        expect(seenLevels[seenLevels.length - 1]).toBe(1)
        if (resolvedBytes !== null) {
            const dv = new DataView(resolvedBytes.buffer, resolvedBytes.byteOffset, resolvedBytes.byteLength)
            const v9Flags = dv.getUint32(40, true)
            expect(v9Flags & (128 | 256 | 512)).toBe(128 | 256 | 512)
            expect(v9Flags & V9_FLAG_DELTA_PLANES).toBe(V9_FLAG_DELTA_PLANES)
            const parsed = parseChecksummedPersistedTermLookupIndex(resolvedBytes)
            const decoder = new TextDecoder()
            /**
             * @param {number} keyId
             * @returns {string}
             */
            const decodeKey = (keyId) => decoder.decode(parsed.keyBytes.subarray(parsed.keyOffsets[keyId], parsed.keyOffsets[keyId + 1]))
            expect(parsed.expressionKeys.length).toBe(rowCount)
            expect(decodeKey(parsed.expressionKeys[0])).toBe(rows[0][0])
            expect(decodeKey(parsed.readingKeys[0])).toBe(rows[0][1])
            expect(decodeKey(parsed.expressionKeys[rowCount - 1])).toBe('zz')
            expect(decodeKey(parsed.readingKeys[rowCount - 1])).toBe('z')
            expect(parsed.sequenceKeys[parsed.sequenceRowKeys[rowCount - 1]]).toBe(9999)
        }
    })

    test('compactStorageTarget enables SORTED_FC at level 2 even when keyCount <= rowCount', async () => {
        const {initializeTermContentZstd, compressTermContentZstd} = await import('../ext/js/dictionary/zstd-term-content.js')
        const {parseChecksummedPersistedTermLookupIndex} = await import('../ext/js/dictionary/term-lookup-index.js')
        await initializeTermContentZstd(void 0, {prewarmWorkers: false})
        const rowCount = 18000
        const rows = Array.from({length: rowCount}, (_, i) => {
            const key = `k-${String(i % 15000).padStart(5, '0')}-entry-x`
            return [key, key, '', '', 0, ['g'], i % 500, '']
        })
        /** @type {number[]} */
        const seenLevels = []
        /** @type {Uint8Array|null} */
        let preparedBytes = null
        await parseTermBankWithWasmColumnChunks(
            [encoder.encode(JSON.stringify(rows))],
            3,
            (chunk) => {
                if (chunk.preparedLookupIndexes && chunk.preparedLookupIndexes.size > 0) {
                    preparedBytes = [...chunk.preparedLookupIndexes.values()][0].bytes
                }
            },
            rowCount,
            {
                singleChunk: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                prepareLookupIndexes: true,
                compactStorageTarget: true,
                compressLookupKeys: (content, dictName, level) => {
                    seenLevels.push(level ?? 1)
                    return compressTermContentZstd(content, dictName, level)
                },
            },
        )
        const resolvedBytes = /** @type {Uint8Array|null} */ (preparedBytes)
        expect(resolvedBytes).not.toBeNull()
        expect(seenLevels.length).toBeGreaterThanOrEqual(2)
        expect(seenLevels.slice(0, -1).every((level) => level === 2)).toBe(true)
        if (resolvedBytes !== null) {
            const dv = new DataView(resolvedBytes.buffer, resolvedBytes.byteOffset, resolvedBytes.byteLength)
            const keyCount = dv.getUint32(20, true)
            const v9Flags = dv.getUint32(40, true)
            expect(keyCount).toBeLessThanOrEqual(rowCount)
            expect(v9Flags & (128 | 256 | 512)).toBe(128 | 256 | 512)
            const parsed = parseChecksummedPersistedTermLookupIndex(resolvedBytes)
            const decoder = new TextDecoder()
            /**
             * @param {number} keyId
             * @returns {string}
             */
            const decodeKey = (keyId) => decoder.decode(parsed.keyBytes.subarray(parsed.keyOffsets[keyId], parsed.keyOffsets[keyId + 1]))
            expect(decodeKey(parsed.expressionKeys[0])).toBe(rows[0][0])
            expect(decodeKey(parsed.expressionKeys[rowCount - 1])).toBe(rows[rowCount - 1][0])
        }
    })

    test('unsegmented high-key-ratio chunk succeeds natively with retired-scratch fallback', async () => {
        const {initializeTermContentZstd, compressTermContentZstd} = await import('../ext/js/dictionary/zstd-term-content.js')
        await initializeTermContentZstd(void 0, {prewarmWorkers: false})
        const {parseChecksummedPersistedTermLookupIndex} = await import('../ext/js/dictionary/term-lookup-index.js')
        // Match JMnedict groups 3-4 (~30k rows, ~60k unique keys, > 1 MiB key bytes)
        // where sortedFcCapacity exceeds the retired scratch region.
        const rowCount = 30000
        const rows = Array.from({length: rowCount}, (_, i) => [
            `unseg-expr-${String(i).padStart(7, '0')}`,
            `unseg-read-${String(i).padStart(7, '0')}`,
            '',
            '',
            0,
            ['g'],
            i,
            '',
        ])
        let preparedCount = 0
        await parseTermBankWithWasmColumnChunks(
            [encoder.encode(JSON.stringify(rows))],
            3,
            (chunk) => {
                preparedCount += chunk.preparedLookupIndexes?.size ?? 0
                for (const {bytes} of chunk.preparedLookupIndexes?.values() ?? []) {
                    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                    const buckets = view.getUint32(48, true)
                    expect(buckets).toBe(12)
                    const {keyOffsets, keyBytes} = parseChecksummedPersistedTermLookupIndex(bytes)
                    const decoder = new TextDecoder()
                    for (let bucket = 1; bucket < buckets; ++bucket) {
                        const boundary = view.getUint16(56 + bucket * 2, true)
                        for (const id of [boundary - 1, boundary]) {
                            const expected = id < rowCount ? rows[id][0] : rows[id - rowCount][1]
                            expect(decoder.decode(keyBytes.subarray(keyOffsets[id], keyOffsets[id + 1]))).toBe(expected)
                        }
                    }
                }
            },
            rowCount,
            {
                singleChunk: true,
                prepareLookupIndexes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                validateGlossaryTypes: true,
                experimentalLookupScratchReuse: true,
                compactStorageTarget: true,
                compressLookupKeys: (content, dictName, level) => compressTermContentZstd(content, dictName, level),
            },
        )
        expect(preparedCount).toBe(1)
        const profile = consumeLastTermBankWasmParseProfile()
        expect(profile?.nativeLookupScratchReuseMisses ?? 0).toBe(0)
    })

    test('kana-rich compact SORTED_FC uses retired-scratch compact-kana workspace', async () => {
        const {initializeTermContentZstd, compressTermContentZstd} = await import('../ext/js/dictionary/zstd-term-content.js')
        const {parseChecksummedPersistedTermLookupIndex} = await import('../ext/js/dictionary/term-lookup-index.js')
        await initializeTermContentZstd(void 0, {prewarmWorkers: false})
        const rowCount = 4000
        const kanaPad = 'あいうえおかきくけこさしすせそたちつてと'
        const rows = Array.from({length: rowCount}, (_, i) => {
            const bucket = Math.floor(i / 32)
            const lane = i % 32
            const expr = `かなみだし${kanaPad}${String(bucket).padStart(3, '0')}漢字${String(lane).padStart(2, '0')}`
            const read = `かなよみ${kanaPad}${String(bucket).padStart(3, '0')}かたかな${String(lane).padStart(2, '0')}`
            return [expr, read, '', '', i % 5, ['gloss-padding-entry-text-for-retired-scratch-space-0123456789'], 200 + (i % 40), '']
        })
        /** @type {Uint8Array|null} */
        let preparedBytes = null
        await parseTermBankWithWasmColumnChunks(
            [encoder.encode(JSON.stringify(rows))],
            3,
            (chunk) => {
                if (chunk.preparedLookupIndexes && chunk.preparedLookupIndexes.size > 0) {
                    const first = [...chunk.preparedLookupIndexes.values()][0]
                    preparedBytes = first.bytes
                }
            },
            rowCount,
            {
                singleChunk: true,
                prepareLookupIndexes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                validateGlossaryTypes: true,
                experimentalLookupScratchReuse: true,
                compactStorageTarget: true,
                compressLookupKeys: (content, dictName, level) => compressTermContentZstd(content, dictName, level),
            },
        )
        const resolvedBytes = /** @type {Uint8Array|null} */ (preparedBytes)
        expect(resolvedBytes).not.toBeNull()
        const profile = consumeLastTermBankWasmParseProfile()
        expect(profile?.nativeLookupScratchReuseMisses ?? 0).toBe(0)
        if (resolvedBytes !== null) {
            const dv = new DataView(resolvedBytes.buffer, resolvedBytes.byteOffset, resolvedBytes.byteLength)
            const v9Flags = dv.getUint32(40, true)
            expect(v9Flags & (128 | 256 | 512 | 1024)).toBe(128 | 256 | 512 | 1024)
            const parsed = parseChecksummedPersistedTermLookupIndex(resolvedBytes)
            const decoder = new TextDecoder()
            /**
             * @param {number} keyId
             * @returns {string}
             */
            const decodeKey = (keyId) => decoder.decode(parsed.keyBytes.subarray(parsed.keyOffsets[keyId], parsed.keyOffsets[keyId + 1]))
            expect(decodeKey(parsed.expressionKeys[0])).toBe(rows[0][0])
            expect(decodeKey(parsed.readingKeys[0])).toBe(rows[0][1])
            expect(decodeKey(parsed.expressionKeys[rowCount - 1])).toBe(rows[rowCount - 1][0])
            expect(decodeKey(parsed.readingKeys[rowCount - 1])).toBe(rows[rowCount - 1][1])
            expect(parsed.sequenceKeys[parsed.sequenceRowKeys[rowCount - 1]]).toBe(rows[rowCount - 1][6])
        }
    })

    test('wave4c copy_valid_utf8_cjk_fast validates 12/6/3-byte CJK lanes and rejects bad continuation bytes', async () => {
        const wasmBytes = await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))
        const module = await WebAssembly.compile(wasmBytes)
        const instance = await WebAssembly.instantiate(module, {env: {}})
        const exp = /** @type {{memory: WebAssembly.Memory, wasm_reset_heap: () => void, wasm_alloc: (n: number) => number, parse_term_bank: (...args: number[]) => number, build_term_string_plan: (...args: number[]) => number}} */ (instance.exports)

        /**
         * @param {Uint8Array} payload
         * @param {number} rowCount
         * @returns {number}
         */
        const runStringPlan = (payload, rowCount) => {
            exp.wasm_reset_heap()
            const jsonPtr = exp.wasm_alloc(payload.byteLength)
            new Uint8Array(exp.memory.buffer, jsonPtr, payload.byteLength).set(payload)
            const metasPtr = exp.wasm_alloc(rowCount * 64)
            const parsedCount = exp.parse_term_bank(jsonPtr, payload.byteLength, metasPtr, rowCount)
            expect(parsedCount).toBe(rowCount)
            const strCap = Math.max(64, payload.byteLength)
            const stringsPtr = exp.wasm_alloc(strCap)
            const lengthsPtr = exp.wasm_alloc(rowCount * 4)
            const offsetsPtr = exp.wasm_alloc(rowCount * 8)
            const hashesPtr = exp.wasm_alloc(rowCount * 8)
            const exprIdxPtr = exp.wasm_alloc(rowCount * 4)
            const readIdxPtr = exp.wasm_alloc(rowCount * 4)
            const hashTblPtr = exp.wasm_alloc(64 * 4)
            new Uint8Array(exp.memory.buffer, hashTblPtr, 64 * 4).fill(0)
            const uniqueCountPtr = exp.wasm_alloc(4)
            return exp.build_term_string_plan(
                jsonPtr,
                metasPtr,
                0,
                rowCount,
                stringsPtr,
                strCap,
                lengthsPtr,
                offsetsPtr,
                hashesPtr,
                exprIdxPtr,
                readIdxPtr,
                hashTblPtr,
                64,
                uniqueCountPtr,
            )
        }

        const validRows = [
            ['漢字', 'かんじ', '', '', 0, ['g1'], 1, ''],
            ['日本語辞典', 'にほんごじてん', '', '', 0, ['g2'], 2, ''],
            ['東京大学自然言語処理', 'とうきょうだいがく', '', '', 0, ['g3'], 3, ''],
            ['一二三四五六七八九十', 'いちにさん', '', '', 0, ['g4'], 4, ''],
        ]
        expect(runStringPlan(encoder.encode(JSON.stringify(validRows)), validRows.length)).toBeGreaterThan(0)

        // Corrupt each continuation byte lane of a 12-byte (4-CJK-char) key: b1, b2, b4, b5, b7, b8, b10, b11.
        const baseKey = encoder.encode('日本語辞')
        expect(baseKey.byteLength).toBe(12)
        const contLanes = [1, 2, 4, 5, 7, 8, 10, 11]
        for (const lane of contLanes) {
            const prefix = encoder.encode('[["')
            const suffix = encoder.encode('","","","",0,["g"],1,""]]')
            const badKey = new Uint8Array(baseKey)
            badKey[lane] = 0x41
            const payload = new Uint8Array(prefix.byteLength + badKey.byteLength + suffix.byteLength)
            payload.set(prefix, 0)
            payload.set(badKey, prefix.byteLength)
            payload.set(suffix, prefix.byteLength + badKey.byteLength)
            expect(runStringPlan(payload, 1)).toBe(-4)
        }
    })

    test('wave4c pack_media_diagnostic_keys reuses dead jsonPtr on fresh workers with batchProjectFusedMedia', async () => {
        const rows = Array.from({length: 64}, (_, i) => [
            `漢字${i}`,
            `かな${i}`,
            'name',
            '',
            75,
            [{
                type: 'structured-content',
                content: [
                    {tag: 'div', style: {fontWeight: 'bold', fontSize: '1.2em'}, content: `Character ${i}`},
                    {tag: 'img', path: `img/c${i}.webp`, width: 80, height: 100, sizeUnits: 'px', collapsible: false, collapsed: false, background: false},
                ],
            }],
            i + 1,
            '',
        ])
        /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').ProjectedMediaReferences|undefined} */
        let projected
        await parseTermBankWithWasmColumnChunks(
            [encoder.encode(JSON.stringify(rows))],
            3,
            (chunk) => {
                if (chunk.batchProjectedMedia) {
                    projected = chunk.batchProjectedMedia
                }
            },
            rows.length,
            {
                singleChunk: true,
                emitTermByteLists: false,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                validateGlossaryTypes: true,
                mediaHintFastScan: true,
                projectImagePaths: true,
                deduplicateProjectedMedia: true,
                batchProjectFusedMedia: true,
                experimentalFusedSingleBank: true,
                experimentalGroupLocalContentDedup: true,
                experimentalLookupScratchReuse: true,
            },
        )
        expect(projected).toBeDefined()
        if (typeof projected !== 'undefined') {
            expect(projected.paths.length).toBe(rows.length)
            expect(projected.paths[0]).toBe('img/c0.webp')
            expect(projected.paths[63]).toBe('img/c63.webp')
            const diag = projected.diagnosticKeys
            expect(diag).not.toBeNull()
            if (diag !== null) {
                const dec = new TextDecoder()
                const s0 = diag.spans
                expect(dec.decode(diag.bytes.subarray(s0[0], s0[0] + s0[1]))).toBe('漢字0')
                expect(dec.decode(diag.bytes.subarray(s0[2], s0[2] + s0[3]))).toBe('かな0')
                const last = (rows.length - 1) * 4
                expect(dec.decode(diag.bytes.subarray(s0[last], s0[last] + s0[last + 1]))).toBe('漢字63')
                expect(dec.decode(diag.bytes.subarray(s0[last + 2], s0[last + 2] + s0[last + 3]))).toBe('かな63')
            }
        }
    })

    test('wave4d withColumnarContentBlocksNative reuses deadScratchRegions without growing memory and guards overlaps', async () => {
        const rows = Array.from({length: 16}, (_, i) => [
            `term_${i}`,
            `かな_${i}`,
            i % 2 === 0 ? 'v5r' : 'long_pos_tag_alpha beta_tag gamma_tag',
            i % 2 === 0 ? 'd' : 'def_tag_one def_tag_two',
            10,
            [`Glossary entry number ${i} with 0123456789abcdef ascii and ひらがな日本語`],
            i + 1,
            i % 2 === 0 ? '' : 'term_tag_long_value',
        ])
        /** @type {Awaited<ReturnType<typeof inflateCompressedTermBankSourcesWasm>>} */
        const preloaded = await inflateCompressedTermBankSourcesWasm(
            [compressed(JSON.stringify(rows), 8)],
            flags(0b001100),
            false,
        )
        const wasm = preloaded.wasm
        /** @type {Array<{source: Uint8Array, contentMeta: Uint32Array, uniqueRowIndexes: Uint32Array, uniqueCount: number, useUniqueMeta: boolean}>} */
        const captured = []
        await parseTermBankWithWasmColumnChunks(
            [encoder.encode(JSON.stringify(rows))],
            3,
            (chunk) => {
                const base = chunk.contentBytesBaseOffset ?? 0
                const len = chunk.contentBytesLength ?? 0
                captured.push({
                    source: new Uint8Array(chunk.contentBytesBuffer?.slice(base, base + len) ?? []),
                    contentMeta: new Uint32Array(chunk.contentMetaList ?? []),
                    uniqueRowIndexes: new Uint32Array(chunk.contentDedupPlan?.uniqueRowIndexes ?? []),
                    uniqueCount: chunk.contentDedupPlan?.uniqueCount ?? 0,
                    useUniqueMeta: chunk.contentMetaByUniqueIndex === true,
                })
            },
            rows.length,
            {
                singleChunk: true,
                emitTermByteLists: false,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                validateGlossaryTypes: true,
                experimentalGroupLocalContentDedup: true,
            },
        )
        expect(captured.length).toBe(1)
        const input = captured[0]
        const snapshot = (/** @type {Parameters<typeof withColumnarContentBlocksNative>[1]['deadScratchRegions']} */ deadScratchRegions) => withColumnarContentBlocksNative(wasm, {
            ...input,
            targetBytes: 1024 * 1024,
            compactDedup: true,
            noNulGuaranteed: true,
            compactKana: true,
            deadScratchRegions,
        }, (packed) => ({
            packedBuffer: new Uint8Array(packed.packedBuffer),
            uniqueHash1s: new Uint32Array(packed.uniqueHash1s),
            uniqueHash2s: new Uint32Array(packed.uniqueHash2s),
            blockStartIndexes: new Uint32Array(packed.blockStartIndexes),
            blockOffsets: new Uint32Array(packed.blockOffsets),
            blockUncompressedLengths: new Uint32Array(packed.blockUncompressedLengths),
            rawUncompressedBytes: packed.rawUncompressedBytes,
        }))

        const baseline = snapshot(void 0)
        expect(baseline).not.toBeNull()

        // Reserve a dead region large enough for output + scratch, then verify zero growth and exact parity.
        const arenaBytes = 4 * 1024 * 1024
        const savedHeapBeforeArena = wasm.wasm_get_heap_ptr?.() ?? 0
        const deadPtr = wasm.wasm_alloc(arenaBytes)
        const memBytesAfterArena = wasm.memory.buffer.byteLength
        const heapBeforeCall = wasm.wasm_get_heap_ptr?.() ?? 0
        try {
            const reused = snapshot([{pointer: deadPtr, byteLength: arenaBytes}])
            expect(reused).toStrictEqual(baseline)
            expect(wasm.memory.buffer.byteLength).toBe(memBytesAfterArena)
            expect(wasm.wasm_get_heap_ptr?.() ?? 0).toBe(heapBeforeCall)

            // Overlapping / undersized / out-of-bounds dead regions must fall back safely without corrupting output.
            const liveSourcePtr = wasm.wasm_alloc(input.source.byteLength)
            new Uint8Array(wasm.memory.buffer, liveSourcePtr, input.source.byteLength).set(input.source)
            const liveSourceView = new Uint8Array(wasm.memory.buffer, liveSourcePtr, input.source.byteLength)
            const sourceBackup = new Uint8Array(input.source)
            const overlapping = withColumnarContentBlocksNative(wasm, {
                ...input,
                source: liveSourceView,
                targetBytes: 1024 * 1024,
                compactDedup: true,
                noNulGuaranteed: true,
                compactKana: true,
                deadScratchRegions: [
                    {pointer: liveSourcePtr, byteLength: input.source.byteLength},
                    {pointer: deadPtr, byteLength: 16},
                    {pointer: wasm.memory.buffer.byteLength, byteLength: 1024},
                ],
            }, (packed) => ({
                packedBuffer: new Uint8Array(packed.packedBuffer),
                uniqueHash1s: new Uint32Array(packed.uniqueHash1s),
                uniqueHash2s: new Uint32Array(packed.uniqueHash2s),
                blockStartIndexes: new Uint32Array(packed.blockStartIndexes),
                blockOffsets: new Uint32Array(packed.blockOffsets),
                blockUncompressedLengths: new Uint32Array(packed.blockUncompressedLengths),
                rawUncompressedBytes: packed.rawUncompressedBytes,
            }))
            expect(overlapping).toStrictEqual(baseline)
            expect(new Uint8Array(liveSourceView)).toStrictEqual(sourceBackup)
        } finally {
            wasm.wasm_set_heap_ptr?.(savedHeapBeforeArena)
        }
    })

    test('wave4d compact_kana_encode_string_plan reuses dead jsonPtr when compactStorageTarget is false', async () => {
        // Construct a kana-rich single-chunk dataset (> 96 KiB UTF-8 keys, uniform sequence)
        // so SORTED_FC + compact_kana_encode_string_plan run even with compactStorageTarget: false.
        const rows = Array.from({length: 1600}, (_, i) => [
            `あいうえおかきくけこさしすせそたちつてと${String(i).padStart(4, '0')}`,
            `なにぬねのはひふへほまみむめもやゆよらりるれろ${String(i).padStart(4, '0')}`,
            'n',
            '',
            10,
            ['g'],
            1,
            '',
        ])
        /** @type {Uint8Array[]} */
        const emittedIndexes = []
        await parseTermBankWithWasmColumnChunks(
            [encoder.encode(JSON.stringify(rows))],
            3,
            (chunk) => {
                for (const entry of chunk.preparedLookupIndexes?.values() ?? []) {
                    emittedIndexes.push(entry.bytes)
                }
            },
            rows.length,
            {
                singleChunk: true,
                emitTermByteLists: false,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                validateGlossaryTypes: true,
                prepareLookupIndexes: true,
                compactStorageTarget: false,
                balancedStorageTarget: true,
                experimentalFusedSingleBank: true,
                experimentalGroupLocalContentDedup: true,
                experimentalLookupScratchReuse: true,
                compressLookupKeys: (bytes) => Uint8Array.from(deflateRawSync(bytes)),
            },
        )
        expect(emittedIndexes.length).toBeGreaterThan(0)
        const bytes = emittedIndexes[0]
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        const v9Flags = dv.getUint32(16 + 24, true)
        expect((v9Flags & V9_FLAG_COMPACT_KANA_KEYS) !== 0).toBe(true)
    })
})
