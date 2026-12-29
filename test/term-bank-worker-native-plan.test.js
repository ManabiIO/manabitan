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

import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {Worker} from 'node:worker_threads'
import {crc32, deflateRawSync, inflateRawSync} from 'node:zlib'
import {afterAll, beforeAll, describe, expect, test, vi} from 'vitest'
import {bundleTermBankParserWorker} from '../dev/bundle-term-bank-parser-worker.js'
import {decodeRawTermContentTokenBinary} from '../ext/js/dictionary/raw-term-content.js'
import {
    copyWasmBackedColumnChunk,
    copyWasmBackedColumnChunkForWorker,
    createFirstImportWarmupSource,
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
} from '../ext/js/dictionary/term-bank-wasm-parser.js'
import {unpackColumnarContentBlocksToEntries} from '../ext/js/dictionary/term-content-block-store.js'
import {advanceZstdFrameInspection, beginZstdFrameInspection} from '../ext/js/dictionary/term-content-zstd-frame-inspector.js'
import {encodePersistedTermLookupIndexFromPreinternedPlan} from '../ext/js/dictionary/term-lookup-index.js'
import {hasCompletePreparedTermLookupIndexes} from '../ext/js/dictionary/term-lookup-index-preparation.js'
import {TermRecordOpfsStore} from '../ext/js/dictionary/term-record-opfs-store.js'
import {decompressEnvelopedTermContentZstd, initializeTermContentZstd} from '../ext/js/dictionary/zstd-term-content.js'

/** @typedef {[string, string, string, string, number, unknown[], number, string]} TermRow */
/** @typedef {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankColumnParserOptions} ParserOptions */
/** @typedef {ReturnType<typeof copyWasmBackedColumnChunk>} Chunk */
/** @typedef {{type: string, chunk?: Chunk, borrowsWorkerMemory?: boolean, error?: unknown, transferObservation?: {count: number, uniqueCount: number, indexOccurrences: number[], previousViewsDetached: boolean}}} WorkerReply */

const encoder = new TextEncoder()
const decoder = new TextDecoder()
/** @type {WebAssembly.Module} */
let wasmModule
let bundledWorkerDirectory = ''
let bundledWorkerUrl = ''
/** @type {ParserOptions} */
const parserOptions = {
    singleChunk: true,
    emitTermByteLists: false,
    computeContentHashes: true,
    emitContentSlab: true,
    emitTokenBinaryContent: true,
    prepareLookupIndexes: true,
    validateGlossaryTypes: true,
}

beforeAll(async () => {
    wasmModule = await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)))
    setTermBankWasmModule(wasmModule)
    const bundle = await bundleTermBankParserWorker(fileURLToPath(new URL('../ext', import.meta.url)))
    bundledWorkerDirectory = await mkdtemp(join(tmpdir(), 'manabitan-parser-worker-bundle-'))
    const path = join(bundledWorkerDirectory, 'term-bank-wasm-parser-worker.mjs')
    await writeFile(path, bundle)
    bundledWorkerUrl = pathToFileURL(path).href
})

afterAll(async () => {
    if (bundledWorkerDirectory !== '') { await rm(bundledWorkerDirectory, {recursive: true, force: true}) }
})

/**
 * @param {number} count
 * @returns {TermRow[]}
 */
function makeRows(count) {
    return Array.from({length: count}, (_, i) => [
        `単語${i}`,
        i % 3 === 0 ? '' : (i % 3 === 1 ? `単語${i}` : `よみ${i}`),
        '',
        '',
        i % 7,
        [`definition ${i % 4}`],
        i % 31,
        '',
    ])
}

/**
 * @param {Worker} worker
 * @param {unknown} request
 * @returns {Promise<WorkerReply>}
 */
function requestWorker(worker, request) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            reject(new Error('Native-plan worker request timed out'))
        }, 15000)
        const cleanup = () => {
            clearTimeout(timer)
            worker.off('message', message)
            worker.off('error', error)
        }
        /** @param {WorkerReply} reply */
        const message = (reply) => {
            cleanup()
            resolve(reply)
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

/**
 * @param {boolean} [disableSharedArrayBuffer=false]
 * @param {boolean} [packaged=false]
 * @param {{module: WebAssembly.Module, dictionary: Uint8Array}|null} [zstd=null]
 * @returns {Promise<Worker>}
 */
async function createWorker(disableSharedArrayBuffer = false, packaged = false, zstd = null) {
    const url = packaged ? bundledWorkerUrl : new URL('../ext/js/dictionary/term-bank-wasm-parser-worker.js', import.meta.url).href
    const bridge = `import {parentPort} from 'node:worker_threads'
        if (${disableSharedArrayBuffer}) { Reflect.set(globalThis, 'SharedArrayBuffer', undefined) }
        let previousViews = []
        globalThis.self = {
            addEventListener: (_, callback) => parentPort.on('message', data => callback({data})),
            postMessage: (data, transfer = []) => {
                if (data.type === 'result' && data.chunk) {
                    const plan = data.chunk.termRecordPreinternedPlan
                    const indexes = [...(data.chunk.preparedLookupIndexes?.values() ?? [])]
                    data.transferObservation = {
                        count: transfer.length,
                        uniqueCount: new Set(transfer).size,
                        indexOccurrences: indexes.map(({bytes}) => transfer.filter(buffer => buffer === bytes.buffer).length),
                        previousViewsDetached: previousViews.every(view => view.byteLength === 0),
                    }
                    const views = [plan.stringsBuffer, plan.stringLengths, plan.expressionIndexes,
                        plan.readingIndexes, ...indexes.map(({bytes}) => bytes)]
                    parentPort.postMessage(data, transfer)
                    previousViews = views
                    return
                }
                parentPort.postMessage(data, transfer)
            },
        }
        await import(${JSON.stringify(url)})
        parentPort.postMessage({type: 'loaded'})`
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bridge)}`))
    try {
        expect((await requestWorker(worker, null)).type).toBe('loaded')
        expect((await requestWorker(worker, {
            type: 'initialize',
            module: wasmModule,
            ...(zstd === null ? {} : {zstdModule: zstd.module, zstdDictionary: zstd.dictionary}),
        })).type).toBe('ready')
        return worker
    } catch (error) {
        await worker.terminate()
        throw error
    }
}

/**
 * @param {Worker} worker
 * @param {TermRow[]} rows
 * @param {ParserOptions} [options]
 * @param {boolean} [compressed=false]
 * @returns {Promise<WorkerReply & {chunk: Chunk}>}
 */
async function parseWorker(worker, rows, options = {}, compressed = false) {
    const sourceBuffers = []
    const sourceMetadata = []
    for (let start = 0; start < rows.length; start += 10000) {
        const raw = encoder.encode(JSON.stringify(rows.slice(start, start + 10000)))
        const source = compressed ? Uint8Array.from(deflateRawSync(raw)) : raw
        sourceBuffers.push(source.buffer)
        sourceMetadata.push({compressionMethod: 8, compressedSize: source.length, uncompressedSize: raw.length, signature: crc32(raw)})
    }
    const reply = await requestWorker(worker, {
        type: 'parse',
        id: 1,
        version: 3,
        sourceBuffers,
        ...(compressed ? {sourceMetadata} : {}),
        options: {...parserOptions, ...options},
    })
    expect(reply.type, JSON.stringify(reply.error)).toBe('result')
    if (!reply.chunk) { throw new Error('Worker returned no column chunk') }
    return {...reply, chunk: reply.chunk}
}

/**
 * @param {Chunk['termRecordPreinternedPlan']} plan
 * @returns {{lengths: number[], strings: number[], expressions: number[], readings: number[]}}
 */
function snapshotPlan(plan) {
    return {lengths: [...plan.stringLengths],
        strings: [...plan.stringsBuffer],
        expressions: [...plan.expressionIndexes],
        readings: [...plan.readingIndexes]}
}

/**
 * @param {Chunk} chunk
 * @param {TermRow[]} rows
 */
function expectRows(chunk, rows) {
    const plan = chunk.termRecordPreinternedPlan
    let offset = 0
    const keys = [...plan.stringLengths].map((length) => {
        const key = decoder.decode(plan.stringsBuffer.subarray(offset, offset + length))
        offset += length
        return key
    })
    expect(offset).toBe(plan.stringsBuffer.byteLength)
    expect([...plan.expressionIndexes].map((index) => keys[index])).toEqual(rows.map((row) => row[0]))
    expect([...plan.readingIndexes].map((index) => keys[index])).toEqual(rows.map((row) => row[1] || row[0]))
    expect([...chunk.readingEqualsExpressionList]).toEqual(rows.map((row) => Number(row[1] === '' || row[1] === row[0])))
}

/**
 * @param {Chunk} chunk
 */
function expectPreparedParity(chunk) {
    expect(hasCompletePreparedTermLookupIndexes(chunk.preparedLookupIndexes, chunk.rowCount)).toBe(true)
    for (const [range, prepared] of chunk.preparedLookupIndexes ?? []) {
        const [start, count] = range.split(':').map(Number)
        const oracle = encodePersistedTermLookupIndexFromPreinternedPlan(
            prepared.preinternedPlan,
            chunk.readingEqualsExpressionList.subarray(start, start + count),
            chunk.sequenceList.subarray(start, start + count),
            count,
        )
        expect(prepared.bytes.byteLength).toBe(oracle.byteLength)
        expect(createHash('sha256').update(prepared.bytes).digest('hex')).toBe(createHash('sha256').update(oracle).digest('hex'))
    }
}

/**
 * @param {Chunk} chunk
 * @returns {Uint8Array}
 */
function expectWholeOwnedPlan(chunk) {
    const prepared = chunk.preparedLookupIndexes?.get(`0:${chunk.rowCount}`)
    if (!prepared) { throw new Error('Missing whole prepared index') }
    const plan = chunk.termRecordPreinternedPlan
    expect(prepared.preinternedPlan).toBe(plan)
    expect(prepared.bytes.buffer).toBeInstanceOf(ArrayBuffer)
    const baseHeader = new Uint32Array(prepared.bytes.buffer, prepared.bytes.byteOffset + 16, 8)
    const v9Flags = baseHeader[3] === 9 ? baseHeader[6] : 0
    if ((v9Flags & 16) === 0) { expect(plan.stringsBuffer.buffer).toBe(prepared.bytes.buffer) }
    if ((v9Flags & 8) === 0 && (v9Flags & 64) === 0) { expect(plan.stringLengths.buffer).toBe(prepared.bytes.buffer) }
    expect(plan.expressionIndexes).toBeInstanceOf(Uint16Array)
    if ((v9Flags & 64) === 0) { expect(plan.expressionIndexes.buffer).toBe(prepared.bytes.buffer) }
    expect(plan.readingIndexes).toBeInstanceOf(Uint16Array)
    expect(plan.readingIndexes.byteLength).toBe(chunk.rowCount * 2)
    expect(plan.readingIndexes.buffer).not.toBe(prepared.bytes.buffer)
    // Equal readings are represented by a sentinel only in the persisted index.
    if ((v9Flags & 64) === 0) {
        const persistedReadings = new Uint16Array(
            prepared.bytes.buffer,
            plan.expressionIndexes.byteOffset + plan.expressionIndexes.byteLength,
            chunk.rowCount,
        )
        for (let i = 0; i < chunk.rowCount; ++i) {
            if (chunk.readingEqualsExpressionList[i] === 1) {
                expect(persistedReadings[i]).toBe(0xffff)
                expect(plan.readingIndexes[i]).toBe(plan.expressionIndexes[i])
            } else {
                expect(persistedReadings[i]).toBe(plan.readingIndexes[i])
            }
        }
    }
    return prepared.bytes
}

test('skips the optional first-import source without stream compression', async () => {
    vi.stubGlobal('CompressionStream', void 0)
    try {
        await expect(createFirstImportWarmupSource()).resolves.toBeNull()
    } finally {
        vi.unstubAllGlobals()
    }
})

test('first-import preparation uses checked DEFLATE and cannot publish or poison the next worker result', async () => {
    const source = await createFirstImportWarmupSource()
    if (!source) { throw new Error('Expected a warmup bank') }
    const raw = inflateRawSync(source.bytes)
    expect(source.compressionMethod).toBe(8)
    expect(source.compressedSize).toBe(source.bytes.length)
    expect(source.uncompressedSize).toBe(raw.length)
    expect(source.signature).toBe(crc32(raw))
    expect(raw.length).toBeLessThan(512 * 1024)

    const worker = await createWorker(false, true, {
        module: await WebAssembly.compile(await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url))),
        dictionary: await readFile(new URL('../ext/lib/zstd-dicts/jmdict.zdict', import.meta.url)),
    })
    try {
        const rows = makeRows(51)
        for (const signature of [source.signature, (source.signature ^ 1) >>> 0]) {
            worker.postMessage({type: 'warm-first-import', source: {...source, signature}})
            const {chunk} = await parseWorker(worker, rows, {precompressTermContentBlocks: true}, true)
            expectRows(chunk, rows)
            expectPreparedParity(chunk)
        }
    } finally {
        await worker.terminate()
    }
})

test('splits compact and balanced worker content into independently readable columnar blocks', async () => {
    const [zstdBytes, dictionary] = await Promise.all([
        readFile(new URL('../ext/lib/zstd.wasm', import.meta.url)),
        readFile(new URL('../ext/lib/zstd-dicts/jmdict.zdict', import.meta.url)),
    ])
    const zstd = {module: await WebAssembly.compile(zstdBytes), dictionary}
    await initializeTermContentZstd(zstd, {prewarmWorkers: false})
    const worker = await createWorker(false, true, zstd)
    try {
        const rows = makeRows(192)
        const text = 'definition '.repeat(744)
        for (let i = 0; i < rows.length; ++i) {
            rows[i][5] = [{type: 'structured-content', content: `${i} ${text}`}]
        }
        for (const {compactStorageTarget, balancedStorageTarget, level} of [
            {compactStorageTarget: true, balancedStorageTarget: false, level: -32},
            {compactStorageTarget: false, balancedStorageTarget: true, level: -48},
            {compactStorageTarget: false, balancedStorageTarget: false, level: 1},
        ]) {
            const options = {
                precompressTermContentBlocks: true,
                balancedStorageTarget,
                compactStorageTarget,
            }
            const {chunk} = await parseWorker(worker, rows, options, true)
            // Pick the matcher for the entire group, including the short last block.
            const explicit = await parseWorker(worker, rows, {...options, termContentCompressionLevel: level}, true)
            expect(chunk.precompressedTermContent?.blockCompressedLengths).toEqual(
                explicit.chunk.precompressedTermContent?.blockCompressedLengths,
            )
            const precompressed = chunk.precompressedTermContent
            const rowUniqueIndexes = chunk.contentUniqueIndexList
            if (!precompressed || rowUniqueIndexes === null) { throw new Error('Expected worker-precompressed content') }
            const {blockBatches, blockBatchCounts, blockCompressedLengths, blockUncompressedLengths, blockStartIndexes, uniqueLengths} = precompressed
            expect(precompressed.columnarBlocks).toBe(true)
            expect(uniqueLengths).toHaveLength(rows.length)
            expect(blockUncompressedLengths).toHaveLength(compactStorageTarget ? 7 : 2)
            if (compactStorageTarget) {
                // Each row fits comfortably. Leave room for the per-block header and checkpoints.
                expect(Math.max(...blockUncompressedLengths)).toBeLessThanOrEqual(256 * 1024 + 1024)
            }

            const blocks = []
            for (const [batchIndex, batch] of blockBatches.entries()) {
                let offset = 0
                for (let i = 0; i < blockBatchCounts[batchIndex]; ++i) {
                    const end = offset + blockCompressedLengths[blocks.length]
                    const length = blockUncompressedLengths[blocks.length]
                    const block = decompressEnvelopedTermContentZstd(batch.subarray(offset, end), null, {maxOutputSize: length})
                    expect(block.byteLength).toBe(length)
                    expect(decoder.decode(block.subarray(0, 4))).toBe('MBC5')
                    blocks.push(block)
                    offset = end
                }
                expect(offset).toBe(batch.byteLength)
            }
            expect(blocks).toHaveLength(blockUncompressedLengths.length)
            const {buffer, offsets, lengths} = unpackColumnarContentBlocksToEntries(blocks, blockStartIndexes, uniqueLengths.length)
            expect(lengths).toEqual(precompressed.uniqueRawLengths)
            for (let b = 0; b < blocks.length; ++b) {
                for (const index of [blockStartIndexes[b], blockStartIndexes[b + 1] - 1]) {
                    const row = rowUniqueIndexes.indexOf(index)
                    expect(row).toBeGreaterThanOrEqual(0)
                    const decoded = decodeRawTermContentTokenBinary(buffer.subarray(offsets[index], offsets[index] + lengths[index]), decoder)
                    if (decoded === null) { throw new Error('Expected reconstructed tokenized content') }
                    expect(JSON.parse(decoded.glossaryJson)).toEqual(rows[row][5])
                }
            }
        }
    } finally { await worker.terminate() }
})

test('retries sparse matches in the worker without overriding an explicit compression level', async () => {
    const [bytes, dictionary] = await Promise.all([
        readFile(new URL('../ext/lib/zstd.wasm', import.meta.url)),
        readFile(new URL('../ext/lib/zstd-dicts/jmdict.zdict', import.meta.url)),
    ])
    const worker = await createWorker(false, true, {module: await WebAssembly.compile(bytes), dictionary})
    try {
        // A short repeated suffix among mostly unrelated bytes. The long
        // stride misses it and returns raw frames larger than the input.
        const rows = makeRows(1514)
        let seed = 42
        for (const row of rows) {
            let text = ''
            for (let j = 0; j < 773; ++j) {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
                text += String.fromCharCode(35 + (seed >>> 24) % 55)
            }
            row[5] = [text + ' glossary']
        }
        const options = {precompressTermContentBlocks: true, compactStorageTarget: false, balancedStorageTarget: true}
        const fast = await parseWorker(worker, rows, {...options, termContentCompressionLevel: -48}, true)
        const dense = await parseWorker(worker, rows, {...options, termContentCompressionLevel: -2}, true)
        const auto = await parseWorker(worker, rows, options, true)
        expect(Boolean(fast.chunk.precompressedTermContent)).toBe(false)
        expect(dense.chunk.precompressedTermContent?.columnarBlocks).toBe(true)
        expect(auto.chunk.precompressedTermContent?.blockCompressedLengths).toEqual(dense.chunk.precompressedTermContent?.blockCompressedLengths)
        expect(auto.chunk.precompressedTermContent?.blockBatches.map((block) => createHash('sha256').update(block).digest('hex'))).toEqual(
            dense.chunk.precompressedTermContent?.blockBatches.map((block) => createHash('sha256').update(block).digest('hex')),
        )
    } finally { await worker.terminate() }
})

test('emits valid MBC2 raw Zstd columnar frames when rawColumnarInitialWrite is enabled', async () => {
    const [bytes, dictionary] = await Promise.all([
        readFile(new URL('../ext/lib/zstd.wasm', import.meta.url)),
        readFile(new URL('../ext/lib/zstd-dicts/jmdict.zdict', import.meta.url)),
    ])
    await initializeTermContentZstd({module: await WebAssembly.compile(bytes), dictionary})
    const worker = await createWorker(false, true, {module: await WebAssembly.compile(bytes), dictionary})
    try {
        const rows = makeRows(1200)
        for (let i = 0; i < rows.length; ++i) {
            rows[i][5] = [`定義テキストあいうえおカキクケコ漢字テスト ${i} ` + 'abcdefghij'.repeat(20)]
        }
        const options = {precompressTermContentBlocks: true, compactStorageTarget: true, balancedStorageTarget: false}
        const raw = await parseWorker(worker, rows, {...options, rawColumnarInitialWrite: true}, true)
        const pre = raw.chunk.precompressedTermContent
        expect(pre?.columnarBlocks).toBe(true)
        expect(pre?.rawZstdInitialWrite).toBe(true)
        if (!pre) { throw new Error('Expected raw precompressed content') }
        expect(pre.compressedBytes).toBeGreaterThan(pre.uncompressedBytes)

        /** @type {Uint8Array[]} */
        const decodedBlocks = []
        let blockIndex = 0
        for (let bi = 0; bi < pre.blockBatches.length; ++bi) {
            const batch = pre.blockBatches[bi]
            let off = 0
            for (let local = 0; local < pre.blockBatchCounts[bi]; ++local) {
                const len = pre.blockCompressedLengths[blockIndex]
                const stored = batch.subarray(off, off + len)
                const frame = stored.subarray(12)
                const read = async (/** @type {number} */ o, /** @type {number} */ l) => frame.subarray(o, o + l)
                const startCursor = await beginZstdFrameInspection(read, 0, frame.byteLength, {
                    expectedDecodedLength: pre.blockUncompressedLengths[blockIndex],
                })
                const inspected = await advanceZstdFrameInspection(read, startCursor, {maxBlockHeaders: 256})
                expect(inspected.cursor.complete).toBe(true)
                expect(inspected.sourceStoredLength).toBe(frame.byteLength)
                const decoded = decompressEnvelopedTermContentZstd(stored, null, {maxOutputSize: pre.blockUncompressedLengths[blockIndex]})
                expect(decoded.byteLength).toBe(pre.blockUncompressedLengths[blockIndex])
                decodedBlocks.push(decoded)
                off += len
                ++blockIndex
            }
        }
        const compressed = await parseWorker(worker, rows, {...options, rawColumnarInitialWrite: true, termContentCompressionLevel: -2}, true)
        expect(compressed.chunk.precompressedTermContent?.rawZstdInitialWrite).toBeUndefined()
        const {buffer, offsets, lengths} = unpackColumnarContentBlocksToEntries(decodedBlocks, pre.blockStartIndexes, pre.uniqueLengths.length)
        const rowUniqueIndexes = raw.chunk.contentUniqueIndexList
        if (!rowUniqueIndexes) { throw new Error('Expected rowUniqueIndexes') }
        const decoder = new TextDecoder()
        for (const r of [0, 1, 599, 1199]) {
            const u = rowUniqueIndexes[r]
            const decoded = decodeRawTermContentTokenBinary(buffer.subarray(offsets[u], offsets[u] + lengths[u]), decoder)
            if (decoded === null) { throw new Error('Expected decoded entry') }
            expect(JSON.parse(decoded.glossaryJson)).toEqual(rows[r][5])
        }
    } finally { await worker.terminate() }
})

test('SIMD128 compact_kana_encode_utf8 matches scalar reference and rejects invalid UTF-8', async () => {
    const instance = await WebAssembly.instantiate(/** @type {WebAssembly.Module} */ (wasmModule), {})
    const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports))
    if (typeof wasm.encode_compact_kana_utf8 !== 'function') {
        throw new Error('Expected encode_compact_kana_utf8 export')
    }
    /**
     * @param {Uint8Array} src
     * @returns {Uint8Array|null}
     */
    const refEncode = (src) => {
        /** @type {number[]} */
        const out = []
        for (let i = 0; i < src.length;) {
            const b0 = src[i]
            if (b0 < 0x80) {
                out.push(b0)
                ++i
            } else if (b0 >= 0xe1 && b0 <= 0xef && b0 !== 0xed) {
                if (src.length - i < 3) { return null }
                const b1 = src[i + 1]
                const b2 = src[i + 2]
                if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) { return null }
                if (b0 === 0xe3 && b1 >= 0x81 && b1 <= 0x83) {
                    if (b1 === 0x81) {
                        out.push(b2)
                    } else {
                        out.push((b1 + 0x3e) & 0xff, b2)
                    }
                } else {
                    out.push(b0, b1, b2)
                }
                i += 3
            } else if (b0 === 0xe0 || b0 === 0xed) {
                if (src.length - i < 3) { return null }
                const b1 = src[i + 1]
                const b2 = src[i + 2]
                if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 > 0x9f)) { return null }
                out.push(b0, b1, b2)
                i += 3
            } else if (b0 >= 0xc2 && b0 <= 0xdf) {
                if (src.length - i < 2 || (src[i + 1] & 0xc0) !== 0x80) { return null }
                out.push(b0, src[i + 1])
                i += 2
            } else if (b0 >= 0xf0 && b0 <= 0xf4) {
                if (src.length - i < 4) { return null }
                const b1 = src[i + 1]
                const b2 = src[i + 2]
                const b3 = src[i + 3]
                if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 || (b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 > 0x8f)) { return null }
                out.push(b0, b1, b2, b3)
                i += 4
            } else {
                return null
            }
        }
        return Uint8Array.from(out)
    }
    const enc = new TextEncoder()
    const samples = [
        '',
        'a',
        'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん',
        'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲンー・',
        '漢字表現日本語辞書大規模検証用文字列テスト遠近高低大小',
        'abcあいうdefアイウghi漢字jkl😀mnoあいうえおp',
        'ぁぃぅぇぉっゃゅょゎゟ゠ァィゥェォヵヶヿ',
        '日本語のtest😀123漢字あいうえおカタカナ混合abc',
        'ééééαβγδ😀😀😀😀',
        'あい',
        'アイ',
        '漢字',
        'あいうえ',
        'アイウエ',
        '漢字表現',
        'あいうえお',
        'アイウエオ',
        '漢字表現語',
        new Uint8Array([0xe4, 0xb8, 0x80, 0xe4, 0xb8, 0x40]),
        new Uint8Array([0xe3, 0x82, 0x80, 0xe3, 0x83, 0x40]),
        // Invalid sequences must fail identically
        new Uint8Array([0xe3, 0x81, 0x82, 0xe3, 0x81, 0x82, 0xe3, 0x81, 0x82, 0xe3, 0x81, 0x82, 0xe3, 0x81]),
        new Uint8Array([0xe4, 0xb8, 0x80, 0xe4, 0xb8, 0x80, 0xe4, 0xb8, 0x80, 0xe4, 0xb8, 0x80, 0xe4, 0x00, 0x80, 0x80]),
        new Uint8Array([0xe3, 0x82, 0x80, 0xe3, 0x83, 0x80, 0xe3, 0x82, 0x80, 0xe3, 0x83, 0x40, 0, 0, 0, 0]),
        new Uint8Array([0xe3, 0x81, 0x82, 0xe3, 0x81, 0x7f, 0, 0, 0, 0]),
        new Uint8Array([0xed, 0xa0, 0x80]),
        new Uint8Array([0xe0, 0x9f, 0x80]),
    ]
    // Exercise all 3^4 widths and both two-byte prefixes, including
    // the next group starting at an unaligned output position.
    for (let code = 0; code < 256; ++code) {
        const chars = ['漢', 'あ', 'ん', 'カ']
        const group = [0, 2, 4, 6].map((shift) => chars[(code >> shift) & 3]).join('')
        samples.push(group, `x${group}カ漢あん!`)
    }
    for (let pos = 0; pos < 12; ++pos) {
        const invalid = enc.encode('漢あんカ')
        invalid[pos] = 0xff
        samples.push(invalid)
    }
    const saved = wasm.wasm_get_heap_ptr?.() ?? 0
    try {
        for (const s of samples) {
            const input = typeof s === 'string' ? enc.encode(s) : s
            const srcPtr = wasm.wasm_alloc(Math.max(16, input.byteLength + 16))
            const dstPtr = wasm.wasm_alloc(Math.max(16, input.byteLength + 16))
            new Uint8Array(wasm.memory.buffer, srcPtr, input.byteLength).set(input)
            const guard = new Uint8Array(wasm.memory.buffer, dstPtr + input.byteLength, 16)
            guard.fill(0xa5)
            const actualLen = wasm.encode_compact_kana_utf8(srcPtr, input.byteLength, dstPtr)
            expect(guard.every((byte) => byte === 0xa5)).toBe(true)
            const expected = refEncode(input)
            if (expected === null) {
                expect(actualLen).toBe(-1)
            } else {
                expect(actualLen).toBe(expected.byteLength)
                expect(new Uint8Array(wasm.memory.buffer, dstPtr, actualLen)).toEqual(expected)
            }
        }
        // Prefix length sweep on mixed Japanese string
        const longJp = enc.encode('あいうえおアイウエオ漢字ABCDE12345をんー・遠近')
        for (let len = 0; len <= longJp.byteLength; ++len) {
            const slice = longJp.subarray(0, len)
            const srcPtr = wasm.wasm_alloc(Math.max(16, len + 16))
            const dstPtr = wasm.wasm_alloc(Math.max(16, len + 16))
            new Uint8Array(wasm.memory.buffer, srcPtr, len).set(slice)
            const actualLen = wasm.encode_compact_kana_utf8(srcPtr, len, dstPtr)
            const expected = refEncode(slice)
            if (expected === null) {
                expect(actualLen).toBe(-1)
            } else {
                expect(actualLen).toBe(expected.byteLength)
                expect(new Uint8Array(wasm.memory.buffer, dstPtr, actualLen)).toEqual(expected)
            }
        }
    } finally {
        wasm.wasm_set_heap_ptr?.(saved)
    }
})

describe.each([
    {name: 'source', packaged: false},
    {name: 'packaged', packaged: true},
])('worker-owned whole native lookup plans ($name)', ({packaged}) => {
    test.each([false, true])('shares owned columns and survives the next heap reset; private-only=%s', async (disableSharedArrayBuffer) => {
        const worker = await createWorker(disableSharedArrayBuffer, packaged)
        try {
            const rows = makeRows(12)
            const first = await parseWorker(worker, rows)
            const bytes = expectWholeOwnedPlan(first.chunk)
            expectRows(first.chunk, rows)
            expectPreparedParity(first.chunk)
            expect(first.transferObservation?.count).toBe(first.transferObservation?.uniqueCount)
            expect(first.transferObservation?.indexOccurrences).toEqual([1])
            const planSnapshot = snapshotPlan(first.chunk.termRecordPreinternedPlan)
            const indexSnapshot = Uint8Array.from(bytes)
            const second = await parseWorker(worker, makeRows(1000))
            expect(second.transferObservation?.previousViewsDetached).toBe(true)
            expect(snapshotPlan(first.chunk.termRecordPreinternedPlan)).toEqual(planSnapshot)
            expect(bytes).toEqual(indexSnapshot)

            // The storage owner transfers its new envelope, never this aliased payload.
            const store = new TermRecordOpfsStore()
            const envelope = store._createLookupIndexChunk(1, rows.length, 0, bytes, new Uint8Array(rows.length * 12))
            expect(envelope.buffer).not.toBe(bytes.buffer)
            const transferred = structuredClone(envelope, {transfer: [envelope.buffer]})
            expect(envelope.byteLength).toBe(0)
            expect(transferred.byteLength).toBeGreaterThan(bytes.byteLength)
            expect(bytes).toEqual(indexSnapshot)
            expect(snapshotPlan(first.chunk.termRecordPreinternedPlan)).toEqual(planSnapshot)
        } finally { await worker.terminate() }
    })

    test('retains projected media and routing while borrowed content is released for another parse', async () => {
        const worker = await createWorker(false, packaged)
        try {
            const rows = makeRows(3)
            for (let i = 0; i < rows.length; ++i) {
                rows[i][5] = [{type: 'image', path: `画像/${i}.png`}, 'text'.repeat(1024)]
            }
            const reply = await parseWorker(worker, rows, {
                ownContentBytes: true, projectImagePaths: true, mediaHintFastScan: true, prepareLookupRoute: true,
            }, true)
            const bytes = expectWholeOwnedPlan(reply.chunk)
            expectRows(reply.chunk, rows)
            expectPreparedParity(reply.chunk)
            expect(reply.borrowsWorkerMemory).toBe(true)
            expect(reply.chunk.mediaRows).toHaveLength(0)
            expect(reply.chunk.projectedMedia?.paths).toEqual(['画像/0.png', '画像/1.png', '画像/2.png'])
            const prepared = reply.chunk.preparedLookupIndexes?.get(`0:${rows.length}`)
            expect(prepared?.routeFilter).toBeInstanceOf(Uint32Array)
            const planSnapshot = snapshotPlan(reply.chunk.termRecordPreinternedPlan)
            const indexSnapshot = Uint8Array.from(bytes)
            const filterSnapshot = prepared?.routeFilter?.slice()
            const mediaSnapshot = structuredClone(reply.chunk.projectedMedia)
            // As in the production lease, inspect borrowed content before advancing.
            expect(reply.chunk.contentBytesBuffer?.byteLength).toBeGreaterThan(0)
            const next = await parseWorker(worker, makeRows(20), {ownContentBytes: true})
            expect(next.transferObservation?.previousViewsDetached).toBe(true)
            expect(snapshotPlan(reply.chunk.termRecordPreinternedPlan)).toEqual(planSnapshot)
            expect(bytes).toEqual(indexSnapshot)
            expect(prepared?.routeFilter).toEqual(filterSnapshot)
            expect(reply.chunk.projectedMedia).toEqual(mediaSnapshot)
        } finally { await worker.terminate() }
    })

    test('keeps generic snapshots independent of a caller-modified prepared index', async () => {
        let calls = 0
        await parseTermBankWithWasmColumnChunks(encoder.encode(JSON.stringify(makeRows(6))), 3, (chunk) => {
            ++calls
            const plan = chunk.termRecordPreinternedPlan
            const snapshot = snapshotPlan(plan)
            // The public helper must copy the live plan, without trusting a caller's payload.
            chunk.preparedLookupIndexes = new Map([[`0:${chunk.rowCount}`, {
                bytes: new Uint8Array([0x7f]), preinternedPlan: plan,
            }]])
            const copied = copyWasmBackedColumnChunk(chunk)
            expect(copied.termRecordPreinternedPlan.expressionIndexes).toBeInstanceOf(Uint32Array)
            expect(copied.termRecordPreinternedPlan.readingIndexes).toBeInstanceOf(Uint32Array)
            expect(copied.termRecordPreinternedPlan.stringsBuffer.buffer).not.toBe(plan.stringsBuffer.buffer)
            expect(snapshotPlan(copied.termRecordPreinternedPlan)).toEqual(snapshot)
            plan.stringsBuffer.fill(0)
            plan.stringLengths.fill(0)
            plan.expressionIndexes.fill(0)
            plan.readingIndexes.fill(0)
            chunk.preparedLookupIndexes.clear()
            expect(snapshotPlan(copied.termRecordPreinternedPlan)).toEqual(snapshot)
            expect(copied.preparedLookupIndexes?.size).toBe(1)
        }, 64, parserOptions)
        expect(calls).toBe(1)
    })

    test('preserves the copied global plan for a JS fallback and native segmented indexes', async () => {
        const worker = await createWorker(false, packaged)
        try {
            const wideRows = makeRows(6)
            wideRows[0][6] = 2147483648
            const fallback = await parseWorker(worker, wideRows)
            expectRows(fallback.chunk, wideRows)
            expectPreparedParity(fallback.chunk)
            expect(fallback.chunk.termRecordPreinternedPlan.expressionIndexes).toBeInstanceOf(Uint32Array)
            expect(fallback.chunk.termRecordPreinternedPlan.readingIndexes).toBeInstanceOf(Uint32Array)
            for (const prepared of fallback.chunk.preparedLookupIndexes?.values() ?? []) {
                expect(prepared.bytes.buffer).not.toBe(fallback.chunk.termRecordPreinternedPlan.stringsBuffer.buffer)
            }

            const segmentedRows = makeRows(65535)
            const segmented = await parseWorker(worker, segmentedRows)
            expectRows(segmented.chunk, segmentedRows)
            expectPreparedParity(segmented.chunk)
            expect(segmented.chunk.preparedLookupIndexes?.size).toBe(3)
            expect(segmented.chunk.termRecordPreinternedPlan.expressionIndexes).toBeInstanceOf(Uint32Array)
            expect(segmented.chunk.termRecordPreinternedPlan.readingIndexes).toBeInstanceOf(Uint32Array)
            expect(segmented.transferObservation?.indexOccurrences).toEqual([1, 1, 1])
            for (const prepared of segmented.chunk.preparedLookupIndexes?.values() ?? []) {
                expect(prepared.preinternedPlan).not.toBe(segmented.chunk.termRecordPreinternedPlan)
                expect(prepared.bytes.buffer).not.toBe(segmented.chunk.termRecordPreinternedPlan.stringsBuffer.buffer)
                expect(prepared.preinternedPlan.expressionIndexes).toBeInstanceOf(Uint16Array)
                const segBaseHeader = new Uint32Array(prepared.bytes.buffer, prepared.bytes.byteOffset + 16, 8)
                const segV9Flags = segBaseHeader[3] === 9 ? segBaseHeader[6] : 0
                if ((segV9Flags & 64) === 0) {
                    expect(prepared.preinternedPlan.expressionIndexes.buffer).toBe(prepared.bytes.buffer)
                }
                expect(prepared.preinternedPlan.readingIndexes).toBeInstanceOf(Uint16Array)
                expect(prepared.preinternedPlan.readingIndexes.buffer).not.toBe(prepared.bytes.buffer)
                expect(prepared.preinternedPlan.readingIndexes.byteLength).toBe(prepared.preinternedPlan.expressionIndexes.length * 2)
            }
        } finally { await worker.terminate() }
    })

    test('preserves initialization and parse errors and recovers for a valid request', async () => {
        const worker = await createWorker(false, packaged)
        try {
            expect(await requestWorker(worker, {type: 'initialize', module: null})).toMatchObject({
                type: 'initialization-error',
                error: {name: 'TypeError', message: 'Term-bank parser worker module is invalid'},
            })
            for (const {request, message} of [
                {request: {sourceBuffers: [null], version: 3}, message: 'Term-bank parser worker source buffers are invalid'},
                {request: {sourceBuffers: [], version: 2}, message: 'Term-bank parser worker dictionary version is invalid'},
                {request: {sourceBuffers: [new ArrayBuffer(0)], sourceMetadata: [], version: 3}, message: 'Term-bank parser worker compressed source metadata is invalid'},
            ]) {
                expect(await requestWorker(worker, {type: 'parse', id: 1, ...request})).toMatchObject({
                    type: 'parse-error', id: 1, error: {name: 'TypeError', message},
                })
            }
            const raw = encoder.encode(JSON.stringify(makeRows(3)))
            const compressed = Uint8Array.from(deflateRawSync(raw))
            expect(await requestWorker(worker, {
                type: 'parse',
                id: 2,
                version: 3,
                sourceBuffers: [compressed.buffer],
                options: parserOptions,
                sourceMetadata: [{
                    compressionMethod: 8,
                    compressedSize: compressed.length,
                    uncompressedSize: raw.length,
                    signature: (crc32(raw) ^ 1) >>> 0,
                }],
            })).toMatchObject({
                type: 'parse-error',
                id: 2,
                error: {name: 'DictionarySourceIntegrityError', message: expect.stringContaining('ZIP CRC32')},
            })
            const rows = makeRows(3)
            const result = await parseWorker(worker, rows)
            expectRows(result.chunk, rows)
            expectPreparedParity(result.chunk)
        } finally { await worker.terminate() }
    })

    test('omits contentMetaList with a distinct empty buffer when content bytes are precompressed', async () => {
        let calls = 0
        await parseTermBankWithWasmColumnChunks(encoder.encode(JSON.stringify(makeRows(6))), 3, (chunk) => {
            ++calls
            const copied = copyWasmBackedColumnChunkForWorker(chunk, false, false, false, void 0, true, true, false, false)
            expect(copied.contentBytesBuffer?.byteLength).toBe(0)
            expect(copied.contentMetaList).toBeInstanceOf(Uint32Array)
            expect(copied.contentMetaList?.length).toBe(0)
            expect(copied.contentMetaByUniqueIndex).toBe(true)
            expect(copied.contentMetaList?.buffer).not.toBe(copied.contentBytesBuffer?.buffer)
            expect(copied.contentMetaList?.buffer).not.toBe(copied.contentDedupPlan?.resolvedLengths.buffer)
        }, 64, parserOptions)
        expect(calls).toBe(1)
    })
})
