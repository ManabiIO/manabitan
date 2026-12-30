/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {crc32, deflateRawSync} from 'node:zlib'
import {beforeAll, describe, expect, test, vi} from 'vitest'
import {DictionarySourceIntegrityError} from '../ext/js/dictionary/dictionary-source-integrity-error.js'
import {verifyTermBankSourceCrc} from '../ext/js/dictionary/term-bank-source-crc.js'
import {
    consumeLastTermBankWasmParseProfile,
    inflateCompressedTermBankSourcesWasm,
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js'

const encoder = new TextEncoder()
const glossary = `Unicode 日本語 𠮷 \uFEFF ${'repeat '.repeat(600)}`
const rows = Array.from({length: 800}, (_, i) => [`term${i}`, 'reading', '', '', i, [glossary], i, ''])
const banks = [encoder.encode(`\r\n${JSON.stringify(rows)}\t `), encoder.encode(' \n[]\r '), encoder.encode(`\t${JSON.stringify(rows)}\n`)]
/** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnParserOptions} */
const options = {
    computeContentHashes: true,
    emitContentSlab: true,
    emitTokenBinaryContent: true,
    emitTermByteLists: false,
    useNativeStringPlan: true,
    singleChunk: true,
    validateGlossaryTypes: true,
    mediaHintFastScan: true,
}

beforeAll(async () => {
    setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))))
})

/**
 * @param {Uint8Array[]} [values]
 * @returns {import('../ext/js/dictionary/term-bank-wasm-parser.js').CompressedTermBankSource[]}
 */
function sourcesFor(values = banks) {
    return values.map((value, i) => {
        const bytes = new Uint8Array(deflateRawSync(value))
        return {bytes, compressionMethod: 8, compressedSize: bytes.length, uncompressedSize: value.length, signature: crc32(value), filename: `term_bank_${i + 1}.json`}
    })
}

/**
 * @param {import('../ext/js/dictionary/term-bank-wasm-parser.js').PreloadedTermBankSource|Uint8Array[]} source
 * @param {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnParserOptions} [overrides]
 * @returns {Promise<{digest: string, rows: number, firstContentBytes: string[], firstContentHashes: number[][], profile: ReturnType<typeof consumeLastTermBankWasmParseProfile>}>}
 */
async function parse(source, overrides = {}) {
    const preloadedSource = Array.isArray(source) ? void 0 : source
    const hash = createHash('sha256')
    let count = 0
    /** @type {string[]} */
    const firstContentBytes = []
    /** @type {number[][]} */
    const firstContentHashes = []
    await parseTermBankWithWasmColumnChunks(Array.isArray(source) ? source : new Uint8Array(0), 3, (chunk) => {
        if (preloadedSource?.crcSignaturesPtr) { expect(preloadedSource.crcVerified).toBe(true) }
        count += chunk.rowCount
        const plan = chunk.termRecordPreinternedPlan
        for (const value of [
            chunk.readingEqualsExpressionList,
            chunk.scoreList,
            chunk.sequenceList,
            chunk.contentMetaList,
            chunk.contentUniqueIndexList,
            plan.stringLengths,
            plan.stringOffsets,
            plan.stringHashes,
            plan.stringsBuffer,
            plan.expressionIndexes,
            plan.readingIndexes,
        ]) {
            if (!value) { throw new Error('Missing column') }
            hash.update(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
        }
        if (!chunk.contentBytesBuffer || typeof chunk.contentBytesLength !== 'number') { throw new Error('Missing content') }
        const start = chunk.contentBytesBaseOffset ?? 0
        hash.update(chunk.contentBytesBuffer.subarray(start, start + chunk.contentBytesLength))
        if (!chunk.contentMetaList) { throw new Error('Missing content metadata') }
        for (let row = 0; row < Math.min(2, chunk.rowCount); ++row) {
            const meta = row * 4
            const offset = start + chunk.contentMetaList[meta]
            firstContentBytes.push(Buffer.from(chunk.contentBytesBuffer.subarray(offset, offset + chunk.contentMetaList[meta + 1])).toString('base64'))
            firstContentHashes.push([...chunk.contentMetaList.subarray(meta + 2, meta + 4)])
        }
    }, 2048, {...options, ...overrides, preloadedSource})
    return {digest: hash.digest('hex'), rows: count, firstContentBytes, firstContentHashes, profile: consumeLastTermBankWasmParseProfile()}
}

/**
 * Observe the private synchronous handshake without replacing native parsing
 * or CRC computation. A successful callback returns the real verifier status.
 * @param {(source: import('../ext/js/dictionary/term-bank-wasm-parser.js').PreloadedTermBankSource, args: number[], verify: (...args: number[]) => number, fusedArgs: number[]) => number} check
 * @param {Uint8Array[]} [values]
 * @returns {ReturnType<typeof parse>}
 */
async function inspectSourceCrcReceipt(check, values = banks) {
    const source = await inflateCompressedTermBankSourcesWasm(sourcesFor(values), options, true)
    expect(source.crcSignaturesPtr).toBeGreaterThan(0)
    const {wasm} = source
    const originalParse = wasm.parse_and_encode_term_bank_token_binary_dedup
    const originalVerify = wasm.verify_term_bank_source_crcs
    if (typeof originalVerify !== 'function') { throw new Error('Missing native verifier') }
    /** @type {number[]} */
    let fusedArgs = []
    const observeParse = vi.spyOn(wasm, 'parse_and_encode_term_bank_token_binary_dedup').mockImplementation((...args) => {
        fusedArgs = args
        return originalParse(...args)
    })
    const observeVerify = vi.spyOn(wasm, 'verify_term_bank_source_crcs').mockImplementation((...args) => {
        expect(args).toHaveLength(10)
        expect(args[9]).toBeGreaterThan(0)
        return check(source, args, originalVerify, fusedArgs)
    })
    try {
        return await parse(source)
    } finally {
        observeParse.mockRestore()
        observeVerify.mockRestore()
    }
}

/**
 * Overwrite the actual retired allocation, including its descriptors, before
 * parsing. The real native allocator and inflater remain in use throughout.
 * @param {import('../ext/js/dictionary/term-bank-wasm-parser.js').CompressedTermBankSource[]} sources
 * @param {boolean} [reuseCrc=false]
 * @returns {Promise<import('../ext/js/dictionary/term-bank-wasm-parser.js').PreloadedTermBankSource>}
 */
async function overwriteRetiredInflationScratch(sources, reuseCrc = false) {
    const {wasm} = await inflateCompressedTermBankSourcesWasm(sourcesFor([encoder.encode('[]')]), options)
    const original = wasm.inflate_and_join_term_banks
    let scratchStart = 0
    let scratchEnd = 0
    const inflate = vi.spyOn(wasm, 'inflate_and_join_term_banks').mockImplementation((...args) => {
        scratchStart = args[0]
        const result = original(...args)
        scratchEnd = wasm.wasm_alloc(0)
        return result
    })
    let preloaded
    try {
        preloaded = await inflateCompressedTermBankSourcesWasm(sources, options, reuseCrc)
    } finally {
        inflate.mockRestore()
    }
    expect(scratchStart).toBeGreaterThan(preloaded.jsonPtr)
    expect(scratchEnd).toBeGreaterThan(scratchStart)
    const retainedBytes = scratchStart - preloaded.jsonPtr
    const livePrefix = new Uint8Array(wasm.memory.buffer, preloaded.jsonPtr, retainedBytes)
    const expected = createHash('sha256').update(livePrefix).digest('hex')
    expect(wasm.wasm_alloc(scratchEnd - scratchStart)).toBe(scratchStart)
    wasm.memory.grow(1)
    new Uint8Array(wasm.memory.buffer, scratchStart, scratchEnd - scratchStart).fill(0xa5)
    const retained = new Uint8Array(wasm.memory.buffer, preloaded.jsonPtr, retainedBytes)
    expect(createHash('sha256').update(retained).digest('hex')).toBe(expected)
    return preloaded
}

describe('retired compressed source scratch', () => {
    test.each([1, 2, 3])('preserves every column after overwriting scratch for %i banks', async (count) => {
        const texts = [
            ' \n[["one","わん","tag","",-7,["a\\u65e5"],5,""]]\t',
            '[ ]\r\n',
            '\t[["two","","","v1",3,[{"type":"text","text":"second"}],9,"common"]] ',
        ].slice(0, count)
        const values = texts.map((text) => encoder.encode(text))
        const sources = sourcesFor(values)
        if (count > 1) { sources[1] = {...sources[1], bytes: values[1], compressedSize: values[1].length, compressionMethod: 0} }
        const expected = await parse(values)
        const preloaded = await overwriteRetiredInflationScratch(sources)
        const actual = await parse(preloaded)
        expect(actual.rows).toBe(expected.rows)
        expect(actual.digest).toBe(expected.digest)
        expect(preloaded.bankSpanCount).toBe(count > 1 ? count : 0)
    })

    test('keeps empty single-bank output valid after its scratch is reused', async () => {
        const preloaded = await overwriteRetiredInflationScratch(sourcesFor([encoder.encode(' \n[ ]\t')]))
        expect((await parse(preloaded)).rows).toBe(0)
    })

    test('preserves admitted deferred CRC metadata across tail overwrite and growth', async () => {
        const expected = await parse(banks)
        const preloaded = await overwriteRetiredInflationScratch(sourcesFor(), true)
        expect(preloaded.crcSignaturesPtr).toBeGreaterThan(0)
        expect(preloaded.crcStatsPtr).toBeGreaterThan(0)
        const actual = await parse(preloaded)
        expect(actual.digest).toBe(expected.digest)
        expect(preloaded.crcVerified).toBe(true)
        expect((preloaded.crcScannedBytes ?? 0) + (preloaded.crcReusedBytes ?? 0)).toBe(preloaded.uncompressedBytes)
    })

    test('still rejects a deferred CRC error before dispatch after scratch reuse', async () => {
        const sources = sourcesFor()
        sources[0].signature = (sources[0].signature ^ 1) >>> 0
        const preloaded = await overwriteRetiredInflationScratch(sources, true)
        expect(preloaded.crcSignaturesPtr).toBeGreaterThan(0)
        const sink = vi.fn()
        await expect(parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, sink, 2048, {...options, preloadedSource: preloaded})).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
        expect(sink).not.toHaveBeenCalled()
    })
})

describe('raw glossary witness source CRC verification', () => {
    test('matches ordinary CRC and every result byte across whitespace, empty banks, and cross-bank witnesses', async () => {
        const source = sourcesFor()
        const ordinary = await parse(await inflateCompressedTermBankSourcesWasm(source, options))
        const preloaded = await inflateCompressedTermBankSourcesWasm(source, options, true)
        expect(preloaded.crcSignaturesPtr).toBeGreaterThan(0)
        const reused = await parse(preloaded)
        expect(reused.digest).toBe(ordinary.digest)
        expect(reused.rows).toBe(banks.reduce((sum, bytes) => sum + JSON.parse(new TextDecoder().decode(bytes)).length, 0))
        expect(preloaded.crcReusedGlossaryCount).toBe(rows.length * 2 - 1)
        expect((preloaded.crcScannedBytes ?? 0) + (preloaded.crcReusedBytes ?? 0)).toBe(preloaded.uncompressedBytes)
        expect(preloaded.crcReusedBytes).toBeGreaterThan(preloaded.uncompressedBytes * 0.9)
    })

    test('retains adjacent variant witnesses across empty banks and verifies every signature', async () => {
        const variants = rows.map((_, i) => ['語'.repeat(i % 13 + 1), 'ご'.repeat(i % 11 + 1), '名', '', 7, [glossary], 18, ''])
        const bank = encoder.encode(JSON.stringify(variants))
        const source = sourcesFor([bank, encoder.encode('[]'), bank])
        const ordinary = await parse(await inflateCompressedTermBankSourcesWasm(source, options), {experimentalValidatedGlossaryReuse: false})
        const preloaded = await inflateCompressedTermBankSourcesWasm(source, options, true)
        expect(preloaded.crcSignaturesPtr).toBeGreaterThan(0)
        const reused = await parse(preloaded)
        expect(reused.digest).toBe(ordinary.digest)
        expect(preloaded.crcReusedGlossaryCount).toBe(variants.length * 2 - 1)
        source[2].signature = (source[2].signature ^ 1) >>> 0
        await expect(parse(await inflateCompressedTermBankSourcesWasm(source, options, true))).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
    })

    test('verifies alternating glossary lengths that share a shift-table slot', async () => {
        const suffixes = ['', 'x', 'x'.repeat(64), 'x']
        const varyingRows = rows.map((row, i) => [
            ...row.slice(0, 5), [glossary + suffixes[i % suffixes.length]], ...row.slice(6),
        ])
        const source = sourcesFor([
            encoder.encode(JSON.stringify(varyingRows)),
            encoder.encode(JSON.stringify([...varyingRows].reverse())),
        ])
        const ordinary = await parse(await inflateCompressedTermBankSourcesWasm(source, options))
        const preloaded = await inflateCompressedTermBankSourcesWasm(source, options, true)
        expect(preloaded.crcSignaturesPtr).toBeGreaterThan(0)
        const verified = await parse(preloaded)
        expect(preloaded.crcVerified).toBe(true)
        expect(preloaded.crcReusedGlossaryCount).toBeGreaterThan(0)
        expect(verified.rows).toBe(ordinary.rows)
        expect(verified.digest).toBe(ordinary.digest)
    })

    test('keeps canonical-equal but raw-distinct glossary encodings independent', async () => {
        const variants = rows.map((row, i) => [...row.slice(0, 5), i % 2 ? [{type: 'text', text: glossary}] : [glossary], ...row.slice(6)])
        const literal = JSON.stringify(variants)
        const escaped = literal.replaceAll('日本語', String.raw`\u65e5\u672c\u8a9e`).replaceAll('repeat', String.raw`\u0072epeat`)
        expect(escaped).not.toBe(literal)
        expect(JSON.parse(escaped)).toEqual(JSON.parse(literal))
        expect(JSON.stringify(variants[0][5])).not.toBe(JSON.stringify(variants[1][5]))
        const source = sourcesFor([encoder.encode(literal), encoder.encode(JSON.stringify(variants, null, 1)), encoder.encode(escaped)])
        const ordinary = await parse(await inflateCompressedTermBankSourcesWasm(source, options))
        // The ordinary encoder really collapses the text object to its string:
        // these distinct raw spans share both persisted bytes and both hashes.
        expect(ordinary.firstContentBytes[0]).toBe(ordinary.firstContentBytes[1])
        expect(ordinary.firstContentHashes[0]).toEqual(ordinary.firstContentHashes[1])
        const preloaded = await inflateCompressedTermBankSourcesWasm(source, options, true)
        const reused = await parse(preloaded)
        expect(reused.digest).toBe(ordinary.digest)
        expect(preloaded.crcVerified).toBe(true)
    })


    test('does not grant a CRC witness from equal canonical bytes alone', async () => {
        const text = 'a日本語'.repeat(230000)
        const first = ['key', '', '', '', 0, [text], 1, '']
        const second = ['key2', '', '', '', 0, [{type: 'text', text}], 2, '']
        const source = sourcesFor([encoder.encode(JSON.stringify([first])), encoder.encode(JSON.stringify([second]))])
        const ordinary = await parse(await inflateCompressedTermBankSourcesWasm(source, options))
        expect(ordinary.firstContentBytes[0]).toBe(ordinary.firstContentBytes[1])
        expect(ordinary.firstContentHashes[0]).toEqual(ordinary.firstContentHashes[1])
        const preloaded = await inflateCompressedTermBankSourcesWasm(source, options, true)
        expect(preloaded.crcSignaturesPtr).toBeGreaterThan(0)
        expect((await parse(preloaded)).digest).toBe(ordinary.digest)
        expect(preloaded.crcReusedGlossaryCount).toBe(0)
        expect(preloaded.crcReusedBytes).toBe(0)
        expect(preloaded.crcScannedBytes).toBe(preloaded.uncompressedBytes)
        source[1].signature = (source[1].signature ^ 1) >>> 0
        await expect(parse(await inflateCompressedTermBankSourcesWasm(source, options, true))).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
    })

    test.each([0, 1, 2])('rejects a wrong source CRC for bank %i before emitting any rows', async (index) => {
        const source = sourcesFor()
        source[index].signature = (source[index].signature ^ 1) >>> 0
        await expect(inflateCompressedTermBankSourcesWasm(source, options)).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
        const preloaded = await inflateCompressedTermBankSourcesWasm(source, options, true)
        const sink = vi.fn()
        await expect(parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, sink, 2048, {...options, preloadedSource: preloaded})).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
        expect(sink).not.toHaveBeenCalled()
        expect(preloaded.crcVerified).not.toBe(true)
        expect(() => verifyTermBankSourceCrc(preloaded)).toThrow(DictionarySourceIntegrityError)
        expect((await parse(await inflateCompressedTermBankSourcesWasm(sourcesFor(), options, true))).rows).toBe(1600)
    })

    test.each(['invalid-json', 'escaped-key', 'skip-fused', 'native-throw', 'allocation-failure'])('preserves CRC failure precedence through %s', async (mode) => {
        const changed = [...banks]
        if (mode === 'invalid-json') {
            changed[2] = new Uint8Array(banks[2])
            changed[2][20] = 1
        } else if (mode === 'escaped-key') {
            changed[0] = encoder.encode(new TextDecoder().decode(banks[0]).replace('term0', String.raw`\u0074erm0`))
        }
        const source = sourcesFor(changed)
        source[0].signature = (source[0].signature ^ 1) >>> 0
        const preloaded = await inflateCompressedTermBankSourcesWasm(source, options, true)
        const originalParse = preloaded.wasm.parse_and_encode_term_bank_token_binary_dedup
        const originalAllocate = preloaded.wasm.wasm_alloc
        if (mode === 'native-throw') {
            preloaded.wasm.parse_and_encode_term_bank_token_binary_dedup = () => { throw new WebAssembly.RuntimeError('injected trap') }
        }
        if (mode === 'allocation-failure') { preloaded.wasm.wasm_alloc = () => 0 }
        try {
            await expect(parse(preloaded, {experimentalSkipFusedParse: mode === 'skip-fused'})).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
        } finally {
            preloaded.wasm.parse_and_encode_term_bank_token_binary_dedup = originalParse
            preloaded.wasm.wasm_alloc = originalAllocate
        }
    })

    test('verifies a valid escaped-key fallback before its heap reset', async () => {
        const changed = [...banks]
        changed[0] = encoder.encode(new TextDecoder().decode(banks[0]).replace('term0', String.raw`\u0074erm0`))
        const preloaded = await inflateCompressedTermBankSourcesWasm(sourcesFor(changed), options, true)
        const result = await parse(preloaded)
        expect(result.profile?.fusedParseFallbacks).toBe(1)
        expect(preloaded.crcVerified).toBe(true)
        expect(preloaded.crcReusedBytes).toBe(0)
        expect(result.rows).toBe(1600)
    })

    test('keeps verifier traps sticky without retrying a partially consumed witness array', async () => {
        const preloaded = await inflateCompressedTermBankSourcesWasm(sourcesFor(), options, true)
        const original = preloaded.wasm.verify_term_bank_source_crcs
        const failure = new WebAssembly.RuntimeError('injected CRC trap')
        const verify = vi.fn(() => { throw failure })
        preloaded.wasm.verify_term_bank_source_crcs = verify
        try {
            await expect(parse(preloaded)).rejects.toBe(failure)
            expect(() => verifyTermBankSourceCrc(preloaded)).toThrow(failure)
            expect(verify).toHaveBeenCalledTimes(1)
        } finally {
            preloaded.wasm.verify_term_bank_source_crcs = original
        }
    })

    test.each(['wrapper-first', 'crc-first-wrapper', 'deflate-first', 'crc-first-deflate', 'bom-first'])('preserves ordinary multi-bank failure order for %s', async (mode) => {
        const source = sourcesFor()
        const firstFailure = mode.endsWith('first') || mode === 'bom-first' ? 0 : 2
        const crcFailure = firstFailure === 0 ? 2 : 0
        source[crcFailure].signature = (source[crcFailure].signature ^ 1) >>> 0
        if (mode.includes('deflate')) {
            const bytes = source[firstFailure].bytes.slice(0, 1)
            source[firstFailure] = {...source[firstFailure], bytes, compressedSize: bytes.length}
        } else {
            const original = banks[firstFailure]
            const invalid = new Uint8Array(original.length + (mode === 'bom-first' ? 3 : 0))
            invalid.set(original, mode === 'bom-first' ? 3 : 0)
            if (mode === 'bom-first') {
                invalid.set([0xef, 0xbb, 0xbf])
            } else {
                invalid[0] = 0x7b
            }
            source[firstFailure] = sourcesFor([invalid])[0]
        }
        let expected
        try {
            await inflateCompressedTermBankSourcesWasm(source, options)
        } catch (error) {
            expected = error
        }
        expect(expected).toBeInstanceOf(Error)
        await expect(inflateCompressedTermBankSourcesWasm(source, options, true)).rejects.toThrow(/** @type {Error} */ (expected).message)
    })
})

describe('private completed fused source CRC receipt', () => {
    test('activates once, covers leading/trailing empty banks, and retains legacy witness IDs', async () => {
        const empty = encoder.encode(' \n[ ]\r\t')
        const values = [empty, banks[0], empty, empty, banks[2], empty]
        const expected = await parse(values)
        const actual = await inspectSourceCrcReceipt(({wasm}, args, verify) => {
            const witnesses = new Uint32Array(wasm.memory.buffer, args[7], args[6])
            const original = [...witnesses]
            expect(original[0]).toBe(0xffffffff)
            expect(verify(...args)).toBe(0)
            // Legacy verification consumes the sentinel. Retaining it proves
            // that this call used the new receipt, rather than its fallback.
            expect([...witnesses]).toEqual(original)
            const results = new Uint32Array(wasm.memory.buffer, args[9], values.length * 3)
            let start = 0
            for (let bank = 0; bank < values.length; ++bank) {
                expect([...results.subarray(bank * 3, bank * 3 + 3)]).toEqual([start, values[bank].length, crc32(values[bank])])
                start += values[bank].length
            }
            const stats = [...new Uint32Array(wasm.memory.buffer, args[8], 3)]
            // Reusing the same receipt pointer must take the ordinary path.
            expect(verify(...args)).toBe(0)
            expect(witnesses[0]).not.toBe(0xffffffff)
            expect([...new Uint32Array(wasm.memory.buffer, args[8], 3)]).toEqual(stats)
            return 0
        }, values)
        expect(actual.digest).toBe(expected.digest)
    })

    test('reads a distance-four witness before wrapping its CRC slot across banks', async () => {
        const glossaries = Array.from({length: 4}, (_, i) => `${i}: ${glossary}${'different '.repeat(i * 13)}`)
        const variedRows = Array.from({length: 1600}, (_, i) => [
            `term${i}`, '', '', '', i, [glossaries[i < 8 ? 0 : (i - 7) % 4]], i, '',
        ])
        const values = [
            encoder.encode(JSON.stringify(variedRows.slice(0, 801))),
            encoder.encode('[ ]'),
            encoder.encode(JSON.stringify(variedRows.slice(801))),
        ]
        const expected = await parse(values)
        const actual = await inspectSourceCrcReceipt(({wasm}, args, verify) => {
            const witnesses = new Uint32Array(wasm.memory.buffer, args[7], args[6])
            const original = [...witnesses]
            expect(original.filter((witness, index) => index - witness === 4).length).toBeGreaterThan(1500)
            expect(verify(...args)).toBe(0)
            expect([...witnesses]).toEqual(original)
            const stats = [...new Uint32Array(wasm.memory.buffer, args[8], 3)]
            expect(verify(...args.slice(0, 9))).toBe(0)
            expect([...new Uint32Array(wasm.memory.buffer, args[8], 3)]).toEqual(stats)
            expect(witnesses[0]).not.toBe(0xffffffff)
            return 0
        }, values)
        expect(actual.digest).toBe(expected.digest)
    })

    test('uses full-bank SIMD CRC verification when repeated glossaries are short', async () => {
        const shortGlossary = `short ${'gloss '.repeat(200)}`
        const shortRows = Array.from({length: 2000}, (_, i) => [`short${i}`, 'reading', '', '', i, [shortGlossary], i, ''])
        const values = [encoder.encode(JSON.stringify(shortRows)), encoder.encode(JSON.stringify(shortRows))]
        const preloaded = await inflateCompressedTermBankSourcesWasm(sourcesFor(values), options, true)
        expect(preloaded.crcSignaturesPtr).toBeGreaterThan(0)
        const result = await parse(preloaded)
        expect(result.rows).toBe(4000)
        expect(preloaded.crcVerified).toBe(true)
        expect(preloaded.crcReusedGlossaryCount).toBe(0)
        expect(preloaded.crcScannedBytes).toBe(preloaded.uncompressedBytes)

        const corrupt = sourcesFor(values)
        corrupt[1].signature = (corrupt[1].signature ^ 1) >>> 0
        await expect(parse(await inflateCompressedTermBankSourcesWasm(corrupt, options, true))).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
    })

    test.each(['omitted', 'mismatched'])('consumes a pending receipt on %s verifier entry', async (mode) => {
        await inspectSourceCrcReceipt(({wasm}, args, verify) => {
            const changed = mode === 'omitted' ? args.slice(0, 9) : [...args.slice(0, 9), args[9] + 4]
            const witnesses = new Uint32Array(wasm.memory.buffer, args[7], args[6])
            expect(verify(...changed)).toBe(0)
            expect(witnesses[0]).not.toBe(0xffffffff)
            // The ordinary verifier consumed the IDs. A stale receipt would
            // incorrectly succeed instead of rejecting that consumed array.
            expect(verify(...args)).toBe(-1)
            return 0
        })
    })

    test.each(['source', 'spans', 'signatures', 'metas', 'witnesses'])('requires the original %s pointer', async (field) => {
        await inspectSourceCrcReceipt(({wasm}, args, verify) => {
            /** @type {Record<string, [number, number]>} */
            const ranges = {
                source: [0, args[1]],
                spans: [2, args[3] * 8],
                signatures: [4, args[3] * 4],
                metas: [5, args[6] * 68],
                witnesses: [7, args[6] * 4],
            }
            const [index, length] = ranges[field]
            const copied = wasm.wasm_alloc(length)
            expect(copied).toBeGreaterThan(0)
            new Uint8Array(wasm.memory.buffer, copied, length).set(new Uint8Array(wasm.memory.buffer, args[index], length))
            const changed = [...args]
            changed[index] = copied
            expect(verify(...changed)).toBe(0)
            const witnesses = new Uint32Array(wasm.memory.buffer, changed[7], args[6])
            expect(witnesses[0]).not.toBe(0xffffffff)
            return 0
        })
    })

    test.each(['heap-reset', 'rejected-fused-entry', 'trapping-fused-entry'])('invalidates a pending receipt on %s', async (mode) => {
        await inspectSourceCrcReceipt(({wasm}, args, verify, fusedArgs) => {
            if (mode === 'heap-reset') {
                wasm.wasm_reset_heap()
            } else if (mode === 'rejected-fused-entry') {
                expect(wasm.parse_and_encode_term_bank_token_binary_dedup()).toBe(-1)
            } else {
                const changed = [...fusedArgs]
                changed[32] = wasm.memory.buffer.byteLength
                expect(() => wasm.parse_and_encode_term_bank_token_binary_dedup(...changed)).toThrow(WebAssembly.RuntimeError)
            }
            expect(verify(...args)).toBe(0)
            expect(new Uint32Array(wasm.memory.buffer, args[7], 1)[0]).not.toBe(0xffffffff)
            return 0
        })
    })

    test.each([false, true])('compares current signatures before a later changed span (changed span=%s)', async (changeSpan) => {
        await expect(inspectSourceCrcReceipt(({wasm}, args, verify) => {
            new Uint32Array(wasm.memory.buffer, args[4], args[3])[0] ^= 1
            if (changeSpan) { new Uint32Array(wasm.memory.buffer, args[2], args[3] * 2)[2] += 1 }
            const result = verify(...args)
            expect(result).toBe(-4)
            return result
        })).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
    })

    test('rejects changed span contents through the original verifier', async () => {
        await expect(inspectSourceCrcReceipt(({wasm}, args, verify) => {
            new Uint32Array(wasm.memory.buffer, args[2], args[3] * 2)[2] += 1
            const result = verify(...args)
            expect(result).toBe(-1)
            expect(new Uint32Array(wasm.memory.buffer, args[7], 1)[0]).not.toBe(0xffffffff)
            return result
        })).rejects.toThrow('verifier failed with code -1')
    })

    test.each([false, true])('keeps an all-empty group on full-source verification (changed bytes=%s)', async (changeBytes) => {
        const empty = encoder.encode(`${' '.repeat(2 * 1024 * 1024)}[]\n`)
        const operation = inspectSourceCrcReceipt(({wasm}, args, verify) => {
            expect(args[6]).toBe(0)
            if (changeBytes) { new Uint8Array(wasm.memory.buffer, args[0], 1)[0] = 0x09 }
            const result = verify(...args)
            expect(result).toBe(changeBytes ? -4 : 0)
            if (!changeBytes) { expect([...new Uint32Array(wasm.memory.buffer, args[8], 3)]).toEqual([args[1], 0, 0]) }
            return result
        }, [empty, empty])
        if (changeBytes) {
            await expect(operation).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
        } else {
            expect((await operation).rows).toBe(0)
        }
    })

    test.each(['legacy-fused-abi', 'capacity-fallback'])('retains ordinary verification for %s', async (mode) => {
        // Fused and ordinary paths use different private column layouts. The
        // capacity retry must match the same ordinary path byte-for-byte.
        const expected = await parse(banks, {experimentalSkipFusedParse: mode === 'capacity-fallback'})
        const source = await inflateCompressedTermBankSourcesWasm(sourcesFor(), options, true)
        const {wasm} = source
        const originalParse = wasm.parse_and_encode_term_bank_token_binary_dedup
        const originalVerify = wasm.verify_term_bank_source_crcs
        if (typeof originalVerify !== 'function') { throw new Error('Missing native verifier') }
        const observeParse = vi.spyOn(wasm, 'parse_and_encode_term_bank_token_binary_dedup').mockImplementation((...args) => {
            const changed = mode === 'legacy-fused-abi' ? args.slice(0, 39) : [...args]
            if (mode === 'capacity-fallback') { changed[3] = 1 }
            return originalParse(...changed)
        })
        const observeVerify = vi.spyOn(wasm, 'verify_term_bank_source_crcs').mockImplementation((...args) => {
            if (mode === 'capacity-fallback') {
                expect(args[6]).toBe(0)
                expect(args[9]).toBe(0)
            }
            const result = originalVerify(...args)
            if (mode === 'legacy-fused-abi') { expect(new Uint32Array(wasm.memory.buffer, args[7], 1)[0]).not.toBe(0xffffffff) }
            return result
        })
        try {
            const actual = await parse(source)
            expect(actual.rows).toBe(1600)
            expect(actual.digest).toBe(expected.digest)
            if (mode === 'capacity-fallback') {
                expect(source.crcReusedBytes).toBe(0)
                expect(actual.profile?.fusedParseFallbacks).toBe(1)
            } else {
                expect(source.crcReusedBytes).toBeGreaterThan(0)
                expect(actual.profile?.fusedParseFallbacks).toBe(0)
            }
            expect(observeVerify).toHaveBeenCalledTimes(1)
        } finally {
            observeParse.mockRestore()
            observeVerify.mockRestore()
        }
    })
})
