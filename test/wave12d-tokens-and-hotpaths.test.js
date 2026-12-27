/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {crc32, deflateRawSync} from 'node:zlib'
import {beforeAll, describe, expect, test, vi} from 'vitest'
import {DictionarySourceIntegrityError} from '../ext/js/dictionary/dictionary-source-integrity-error.js'
import {decodeRawTermContentTokenBinary, decodeRawTermContentTokenHeader} from '../ext/js/dictionary/raw-term-content.js'
import {
    consumeLastTermBankWasmParseProfile,
    copyWasmBackedColumnChunkForWorker,
    inflateCompressedTermBankSourcesWasm,
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js'
import {DictionaryImportController} from '../ext/js/pages/settings/dictionary-import-controller.js'
import {SettingsController} from '../ext/js/pages/settings/settings-controller.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', {ignoreBOM: true})

/** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnParserOptions} */
const BASE_OPTIONS = {
    computeContentHashes: true,
    emitContentSlab: true,
    emitTokenBinaryContent: true,
    emitTermByteLists: false,
    useNativeStringPlan: true,
    singleChunk: true,
    validateGlossaryTypes: true,
    mediaHintFastScan: true,
}

/**
 * @param {Uint8Array} bytes
 * @param {number} code2
 * @returns {boolean}
 */
function hasExtToken(bytes, code2) {
    for (let i = 0; i + 1 < bytes.length; ++i) {
        if (bytes[i] === 0x1f && bytes[i + 1] === code2) { return true }
    }
    return false
}

/**
 * @param {Uint8Array} input
 * @returns {Promise<import('../ext/js/dictionary/term-bank-wasm-parser.js').PreloadedTermBankSource>}
 */
async function preloadBank(input) {
    const empty = encoder.encode('[]')
    const compressed = new Uint8Array(deflateRawSync(input))
    const emptyCompressed = new Uint8Array(deflateRawSync(empty))
    const sources = [
        {
            bytes: compressed,
            compressionMethod: /** @type {const} */ (8),
            compressedSize: compressed.length,
            uncompressedSize: input.length,
            signature: crc32(input),
            filename: 'term_bank_1.json',
        },
        {
            bytes: emptyCompressed,
            compressionMethod: /** @type {const} */ (8),
            compressedSize: emptyCompressed.length,
            uncompressedSize: empty.length,
            signature: crc32(empty),
            filename: 'term_bank_2.json',
        },
    ]
    return await inflateCompressedTermBankSourcesWasm(sources, BASE_OPTIONS, false)
}

/**
 * @param {Uint8Array} input
 * @param {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnParserOptions} [overrides]
 * @param {number} [chunkSize=2048]
 * @returns {Promise<{records: Uint8Array[], hashes: number[][], uniqueRowIndexes: Uint32Array, uniqueIndexes: Uint32Array, chunk: import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnChunk, profile: ReturnType<typeof consumeLastTermBankWasmParseProfile>}>}
 */
async function parseRawBank(input, overrides = {}, chunkSize = 2048) {
    const useFused = overrides.experimentalSkipFusedParse !== true
    const preloadedSource = useFused ? await preloadBank(input) : void 0
    /** @type {Uint8Array[]} */
    const records = []
    /** @type {number[][]} */
    const hashes = []
    let uniqueRowIndexes = new Uint32Array(0)
    let uniqueIndexes = new Uint32Array(0)
    /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnChunk|null} */
    let capturedChunk = null
    await parseTermBankWithWasmColumnChunks(
        preloadedSource ? new Uint8Array(0) : input,
        3,
        (chunk) => {
            capturedChunk = chunk
            const base = chunk.contentBytesBaseOffset ?? 0
            const buffer = chunk.contentBytesBuffer
            const metas = chunk.contentMetaList
            if (!buffer || !metas) { throw new Error('Missing content slab') }
            for (let r = 0; r < chunk.rowCount; ++r) {
                const off = base + metas[r * 4]
                const len = metas[r * 4 + 1]
                records.push(buffer.slice(off, off + len))
                hashes.push([metas[r * 4 + 2], metas[r * 4 + 3]])
            }
            uniqueRowIndexes = new Uint32Array(chunk.contentDedupPlan?.uniqueRowIndexes ?? [])
            uniqueIndexes = new Uint32Array(chunk.contentUniqueIndexList ?? [])
        },
        Math.max(2048, chunkSize),
        {...BASE_OPTIONS, ...overrides, ...(preloadedSource ? {preloadedSource} : {})},
    )
    const profile = consumeLastTermBankWasmParseProfile()
    if (capturedChunk === null) { throw new Error('No chunk emitted') }
    return {records, hashes, uniqueRowIndexes, uniqueIndexes, chunk: capturedChunk, profile}
}

/**
 * @param {unknown[][]} rows
 * @param {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnParserOptions} [overrides]
 * @returns {ReturnType<typeof parseRawBank>}
 */
async function parseRows(rows, overrides = {}) {
    return await parseRawBank(encoder.encode(JSON.stringify(rows)), overrides, Math.max(2048, rows.length))
}

/**
 * @param {Uint8Array} record
 * @returns {Uint8Array}
 */
function getGlossaryPayload(record) {
    const header = decodeRawTermContentTokenHeader(record, decoder)
    if (header === null) { throw new Error('Invalid MBR6 header') }
    return record.subarray(header.glossaryJsonOffset, header.glossaryJsonOffset + header.glossaryJsonLength)
}

/**
 * @returns {DictionaryImportController}
 */
function createImportController() {
    return Object.create(DictionaryImportController.prototype)
}

beforeAll(async () => {
    setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))))
})

describe('Wave 12D 0x06 and 0x04 extended glossary tokens', () => {
    test('round-trips JMdict 0x06 tokens 0x2c..0x2f through fused and fallback paths', async () => {
        const glossary = [
            {
                content: [
                    {content: 'ja-text', lang: 'ja'},
                    {content: 'en-text', lang: 'en'},
                    {content: 'de-text', lang: 'de'},
                    {content: 'fr-text', lang: 'fr'},
                    {content: 'link', href: '?query=abc', lang: 'ja', tag: 'a'},
                    {content: 'list', lang: 'en', style: {listStyleType: 'disc'}, tag: 'ul'},
                ],
                type: 'structured-content',
            },
        ]
        const rows = [['語', 'ご', '', '', 0, glossary, 1, '']]
        const fused = await parseRows(rows)
        const fallback = await parseRows(rows, {experimentalSkipFusedParse: true})

        expect(fused.profile?.fusedParseAttempts).toBe(1)
        expect(fused.profile?.fusedParseFallbacks).toBe(0)
        expect(fused.records[0]).toEqual(fallback.records[0])
        expect(fused.hashes[0]).toEqual(fallback.hashes[0])

        const payload = getGlossaryPayload(fused.records[0])
        expect(payload[0]).toBe(0x06)
        for (const code of [0x2c, 0x2d, 0x2e, 0x2f]) {
            expect(hasExtToken(payload, code)).toBe(true)
        }
        const decoded = decodeRawTermContentTokenBinary(fused.records[0], decoder)
        expect(decoded).not.toBeNull()
        expect(decoded?.glossaryJson).toBe(JSON.stringify(glossary))
    })

    test('round-trips Jitendex 0x04 tokens 0x56..0x5b through fused and fallback paths', async () => {
        const glossaryObj = [
            {
                type: 'structured-content',
                content: [
                    {
                        tag: 'ul',
                        lang: 'ja',
                        data: {content: 'sense-groups'},
                        content: {
                            tag: 'li',
                            content: [
                                {tag: 'span', data: {class: 'form-special'}, content: 'special-1'},
                                {tag: 'span', title: 'rare form', data: {class: 'form-special'}, content: 'special-2'},
                                {tag: 'th', data: {content: 'forms-row-senses'}, content: 'senses'},
                            ],
                        },
                    },
                    {
                        tag: 'li',
                        style: {listStyleType: '1. '},
                        data: {content: 'sense'},
                        content: [
                            {tag: 'span', content: 'array-sense-item'},
                        ],
                    },
                    {
                        tag: 'li',
                        style: {listStyleType: '2. '},
                        data: {content: 'sense'},
                        content: {
                            tag: 'span',
                            content: 'single-sense-object',
                        },
                    },
                ],
            },
        ]
        // Serialize with Jitendex-style ", " and ": " spacing.
        const spacedJson = JSON.stringify(glossaryObj, null, 0).replace(/,/g, ', ').replace(/:/g, ': ')
        const rawBank = encoder.encode(`[["遠","とお","", "", 0, ${spacedJson}, 1, ""]]`)
        const fused = await parseRawBank(rawBank)
        const fallback = await parseRawBank(rawBank, {experimentalSkipFusedParse: true})

        expect(fused.profile?.fusedParseAttempts).toBe(1)
        expect(fused.profile?.fusedParseFallbacks).toBe(0)
        expect(fused.records[0]).toEqual(fallback.records[0])
        expect(fused.hashes[0]).toEqual(fallback.hashes[0])

        const payload = getGlossaryPayload(fused.records[0])
        expect(payload[0]).toBe(0x04)
        for (const code of [0x56, 0x57, 0x58, 0x59, 0x5a, 0x5b]) {
            expect(hasExtToken(payload, code)).toBe(true)
        }
        const decoded = decodeRawTermContentTokenBinary(fused.records[0], decoder)
        expect(decoded).not.toBeNull()
        expect(decoded?.glossaryJson).toBe(spacedJson)
    })
})

describe('Wave 12D WASM hotpaths, native uniqueRowIndexes, and CRC ratio', () => {
    test('SIMD128 hash_content_xxh32_pair matches scalar fallback for 15..64 byte records', async () => {
        const targetLengths = [15, 16, 17, 31, 32, 33, 47, 48, 63, 64]
        // MBR6 header (4) + ""\0 ""\0 ""\0 (9) + ["..."] (4) = 17 bytes for empty string.
        const rows = targetLengths.map((len, i) => {
            if (len < 17) {
                return [`s${i}`, '', '', '', i, [''], i, '']
            }
            const bodyLen = len - 17
            return [`t${i}`, '', '', '', i, ['a'.repeat(bodyLen)], i, '']
        })
        const fused = await parseRows(rows)
        const fallback = await parseRows(rows, {experimentalSkipFusedParse: true})
        expect(fused.profile?.fusedParseAttempts).toBe(1)
        expect(fused.profile?.fusedParseFallbacks).toBe(0)
        for (let i = 0; i < rows.length; ++i) {
            expect(fused.records[i]).toEqual(fallback.records[i])
            expect(fused.hashes[i]).toEqual(fallback.hashes[i])
        }
        const seenLengths = new Set(fused.records.map((r) => r.byteLength))
        for (const len of [17, 31, 32, 33, 47, 48, 63, 64]) {
            expect(seenLengths.has(len)).toBe(true)
        }
    })

    test('emits native C uniqueRowIndexes matching JS and detaches borrowed buffer in worker copy', async () => {
        const rows = [
            ['a', 'a', '', '', 0, ['dup1'], 1, ''],
            ['b', 'b', '', '', 0, ['uniq1'], 2, ''],
            ['c', 'c', '', '', 0, ['dup1'], 3, ''],
            ['d', 'd', '', '', 0, ['uniq2'], 4, ''],
            ['e', 'e', '', '', 0, ['dup1'], 5, ''],
        ]
        const fused = await parseRows(rows)
        const fallback = await parseRows(rows, {experimentalSkipFusedParse: true})
        expect(fused.profile?.fusedParseAttempts).toBe(1)
        expect(fused.profile?.fusedParseFallbacks).toBe(0)
        expect([...fused.uniqueRowIndexes]).toEqual([0, 1, 3])
        expect([...fused.uniqueRowIndexes]).toEqual([...fallback.uniqueRowIndexes])
        expect([...fused.uniqueIndexes]).toEqual([...fallback.uniqueIndexes])

        // Verify borrowed WASM uniqueRowIndexes shares WASM memory and detaches on worker copy.
        const borrowed = await parseRows(rows, {borrowWasmUniqueRowIndexes: true})
        expect(borrowed.profile?.fusedParseAttempts).toBe(1)
        const borrowedBuf = borrowed.chunk.contentDedupPlan?.uniqueRowIndexes?.buffer
        expect(borrowedBuf).toBe(borrowed.chunk.termRecordPreinternedPlan.stringsBuffer.buffer)
        const copied = copyWasmBackedColumnChunkForWorker(borrowed.chunk, false, false, false, void 0, true)
        const copiedRows = copied.contentDedupPlan?.uniqueRowIndexes
        expect(copiedRows).toBeInstanceOf(Uint32Array)
        expect([...(copiedRows ?? [])]).toEqual([0, 1, 3])
        expect(copiedRows?.buffer).toBeInstanceOf(ArrayBuffer)
        expect(copiedRows?.buffer).not.toBe(borrowedBuf)
        expect(copiedRows?.byteOffset).toBe(0)
        expect(copiedRows?.byteLength).toBe(copiedRows?.buffer.byteLength)
    })

    test('falls back cleanly when legacy 39-arg fused ABI omits unique_row_indexes_ptr', async () => {
        const rows = [
            ['a', 'a', '', '', 0, ['g1'], 1, ''],
            ['b', 'b', '', '', 0, ['g2'], 2, ''],
            ['c', 'c', '', '', 0, ['g1'], 3, ''],
        ]
        const input = encoder.encode(JSON.stringify(rows))
        const preloaded = await preloadBank(input)
        const original = preloaded.wasm.parse_and_encode_term_bank_token_binary_dedup
        const spy = vi.spyOn(preloaded.wasm, 'parse_and_encode_term_bank_token_binary_dedup')
            .mockImplementation((...args) => original(...args.slice(0, 39)))
        try {
            let uniqueRowIndexes = new Uint32Array(0)
            await parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, (chunk) => {
                uniqueRowIndexes = new Uint32Array(chunk.contentDedupPlan?.uniqueRowIndexes ?? [])
            }, 2048, {...BASE_OPTIONS, preloadedSource: preloaded})
            expect([...uniqueRowIndexes]).toEqual([0, 1])
        } finally {
            spy.mockRestore()
        }
    })

    test('adaptive recent-content-dedup gate keeps bit-identical output after >600 unique rows', async () => {
        /** @type {unknown[][]} */
        const rows = []
        for (let i = 0; i < 650; ++i) {
            rows.push([`u${i}`, `r${i}`, '', '', i, [`unique-glossary-${i}-payload`], i, ''])
        }
        // Late adjacent duplicate run after the window has probed >512 misses.
        for (let i = 0; i < 550; ++i) {
            const g = i < 40 ? `late-dup-${Math.floor(i / 4)}` : `late-dup-${i % 25}`
            rows.push([`d${i}`, `dr${i}`, '', '', i, [g], 1000 + i, ''])
        }
        const fused = await parseRows(rows)
        const fallback = await parseRows(rows, {experimentalSkipFusedParse: true})
        expect(fused.profile?.fusedParseAttempts).toBe(1)
        expect(fused.profile?.fusedParseFallbacks).toBe(0)
        expect(fused.uniqueIndexes).toEqual(fallback.uniqueIndexes)
        expect(fused.uniqueRowIndexes).toEqual(fallback.uniqueRowIndexes)
        expect(fused.hashes).toEqual(fallback.hashes)
    })

    test('activates deferred CRC reuse at compression ratio 10..31 and rejects corrupted CRC', async () => {
        // Construct >4 MiB uncompressed data that compresses cleanly to ~11x-20x (between 10 and 31).
        const filler = Array.from({length: 4000}, (_, i) => [
            `term_${i}_${(i * 2654435761 >>> 0).toString(16)}`,
            `read_${i}_${(i * 1597334677 >>> 0).toString(16)}`,
            '',
            '',
            i,
            [`item-${i % 13}-${(i * 40503 & 0xfff).toString(36)}-${'abcdefghij'.repeat(26)}`],
            i,
            '',
        ])
        const bankBytes = encoder.encode(JSON.stringify(filler).repeat(5).replace(/\]\[/g, ','))
        const compressed = new Uint8Array(deflateRawSync(bankBytes))
        const ratio = bankBytes.length / compressed.length
        expect(bankBytes.length).toBeGreaterThanOrEqual(4 * 1024 * 1024)
        expect(ratio).toBeGreaterThanOrEqual(10)
        expect(ratio).toBeLessThan(32)

        const goodSource = {
            bytes: compressed,
            compressionMethod: /** @type {const} */ (8),
            compressedSize: compressed.length,
            uncompressedSize: bankBytes.length,
            signature: crc32(bankBytes),
            filename: 'term_bank_1.json',
        }
        const empty = encoder.encode('[]')
        const emptyCompressed = new Uint8Array(deflateRawSync(empty))
        const emptySource = {
            bytes: emptyCompressed,
            compressionMethod: /** @type {const} */ (8),
            compressedSize: emptyCompressed.length,
            uncompressedSize: empty.length,
            signature: crc32(empty),
            filename: 'term_bank_2.json',
        }
        const preloaded = await inflateCompressedTermBankSourcesWasm([goodSource, emptySource], BASE_OPTIONS, true)
        expect(preloaded.crcSignaturesPtr).toBeGreaterThan(0)
        await parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, () => {}, 65536, {...BASE_OPTIONS, preloadedSource: preloaded})
        expect(preloaded.crcVerified).toBe(true)

        const badSource = {...goodSource, signature: (goodSource.signature ^ 1) >>> 0}
        const badPreloaded = await inflateCompressedTermBankSourcesWasm([badSource, emptySource], BASE_OPTIONS, true)
        expect(badPreloaded.crcSignaturesPtr).toBeGreaterThan(0)
        await expect(
            parseTermBankWithWasmColumnChunks(new Uint8Array(0), 3, () => {}, 65536, {...BASE_OPTIONS, preloadedSource: badPreloaded}),
        ).rejects.toBeInstanceOf(DictionarySourceIntegrityError)
    })
})

describe('Wave 12D DictionaryImportController optionsFull prefetch', () => {
    /**
     * @param {{optionsRevision?: number, localModifyRevision?: number, profileIndexChangeGeneration?: number, profileId?: string}} state
     * @param {() => Promise<unknown>} getOptionsFullImpl
     * @param {() => Promise<unknown>} tryImportImpl
     * @returns {{controller: DictionaryImportController, getOptionsFull: ReturnType<typeof vi.fn>, addDictionarySettings: ReturnType<typeof vi.fn>, triggerDatabaseUpdated: ReturnType<typeof vi.fn>}}
     */
    function wireController(state, getOptionsFullImpl, tryImportImpl) {
        const controller = createImportController()
        const getOptionsFull = vi.fn(getOptionsFullImpl)
        const addDictionarySettings = vi.fn().mockResolvedValue([])
        const triggerDatabaseUpdated = vi.fn().mockResolvedValue(void 0)
        const verifyVisible = vi.fn().mockResolvedValue(void 0)
        Reflect.set(controller, '_activeImportRunGeneration', 1)
        Reflect.set(controller, '_settingsController', {
            get optionsRevision() { return state.optionsRevision ?? 0 },
            get localModifyRevision() { return state.localModifyRevision ?? 0 },
            get profileIndexChangeGeneration() { return state.profileIndexChangeGeneration ?? 0 },
            getOptionsContext: () => ({profileId: state.profileId ?? 'profile-1', index: 0}),
            getOptionsFull,
            application: {api: {triggerDatabaseUpdated}},
        })
        Reflect.set(controller, '_tryImportDictionaryOffscreen', vi.fn(tryImportImpl))
        Reflect.set(controller, '_addDictionarySettings', addDictionarySettings)
        Reflect.set(controller, '_verifyImportedDictionaryVisible', verifyVisible)
        Reflect.set(controller, '_recordImportDebugSnapshot', vi.fn())
        Reflect.set(controller, '_showErrors', vi.fn())
        return {controller, getOptionsFull, addDictionarySettings, triggerDatabaseUpdated}
    }

    const importZip = /** @type {(...args: unknown[]) => Promise<{errors: Error[], importedTitle: string|null}>} */ (
        Reflect.get(DictionaryImportController.prototype, '_importDictionaryFromZip')
    )
    const sampleResult = {
        result: {title: 'JMdict', revision: '1', sequenced: false, styles: ''},
        errors: [],
        debug: {usesFallbackStorage: false},
    }
    const sampleOptions = {profiles: [{id: 'profile-1', options: {dictionaries: []}}]}

    test('passes prefetched optionsFull on happy path with a single getOptionsFull call', async () => {
        const state = {optionsRevision: 1, localModifyRevision: 2, profileIndexChangeGeneration: 0, profileId: 'profile-1'}
        const {controller, getOptionsFull, addDictionarySettings, triggerDatabaseUpdated} = wireController(
            state,
            async () => sampleOptions,
            async () => sampleResult,
        )
        const res = await importZip.call(controller, new File([], 'jmdict.zip'), null, {}, false, false, 1, vi.fn())
        expect(res.errors).toEqual([])
        expect(getOptionsFull).toHaveBeenCalledTimes(1)
        expect(addDictionarySettings).toHaveBeenCalledWith(sampleResult.result, null, sampleOptions)
        expect(triggerDatabaseUpdated).toHaveBeenCalledTimes(1)
    })

    test.each(['optionsRevision', 'localModifyRevision', 'profileId'])('invalidates prefetch when %s changes during import', async (field) => {
        const state = {optionsRevision: 1, localModifyRevision: 2, profileIndexChangeGeneration: 0, profileId: 'profile-1'}
        const {controller, getOptionsFull, addDictionarySettings} = wireController(
            state,
            async () => sampleOptions,
            async () => {
                if (field === 'optionsRevision') { state.optionsRevision += 1 }
                if (field === 'localModifyRevision') { state.localModifyRevision += 1 }
                if (field === 'profileId') { state.profileId = 'profile-2' }
                return sampleResult
            },
        )
        await importZip.call(controller, new File([], 'jmdict.zip'), null, {}, false, false, 1, vi.fn())
        expect(getOptionsFull).toHaveBeenCalledTimes(1)
        expect(addDictionarySettings).toHaveBeenCalledWith(sampleResult.result, null)
    })

    test('bypasses stale prefetch until all earlier local writes settle, including rejections', async () => {
        const first = Promise.withResolvers()
        const second = Promise.withResolvers()
        const modifySettings = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
        const optionsGetFull = vi.fn().mockResolvedValue(sampleOptions)
        const api = {modifySettings, optionsGetFull, triggerDatabaseUpdated: vi.fn().mockResolvedValue(void 0)}
        const settings = new SettingsController(/** @type {import('../ext/js/application.js').Application} */ (/** @type {unknown} */ ({api})))
        const write1 = settings.modifySettings([])
        const write2 = settings.modifySettings([])
        second.resolve([])
        await write2
        const {controller, addDictionarySettings} = wireController({}, async () => sampleOptions, async () => {
            first.reject(new Error('lost write response'))
            await expect(write1).rejects.toThrow('lost write response')
            return sampleResult
        })
        Reflect.set(controller, '_settingsController', settings)
        await importZip.call(controller, new File([], 'jmdict.zip'), null, {}, false, false, 1, vi.fn())
        expect(optionsGetFull).not.toHaveBeenCalled()
        expect(addDictionarySettings).toHaveBeenCalledWith(sampleResult.result, null)
        const next = wireController({}, async () => sampleOptions, async () => sampleResult)
        Reflect.set(next.controller, '_settingsController', settings)
        await importZip.call(next.controller, new File([], 'jmdict.zip'), null, {}, false, false, 1, vi.fn())
        expect(next.addDictionarySettings).toHaveBeenCalledWith(sampleResult.result, null, sampleOptions)
    })

    test('falls back cleanly to 2-arg _addDictionarySettings when prefetch rejects', async () => {
        const state = {optionsRevision: 1, localModifyRevision: 0, profileIndexChangeGeneration: 0, profileId: 'profile-1'}
        const {controller, getOptionsFull, addDictionarySettings} = wireController(
            state,
            async () => { throw new Error('transient IPC failure') },
            async () => sampleResult,
        )
        const res = await importZip.call(controller, new File([], 'jmdict.zip'), null, {}, false, false, 1, vi.fn())
        expect(res.errors).toEqual([])
        expect(getOptionsFull).toHaveBeenCalledTimes(1)
        expect(addDictionarySettings).toHaveBeenCalledWith(sampleResult.result, null)
    })
})
