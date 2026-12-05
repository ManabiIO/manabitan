/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {Worker} from 'node:worker_threads'
import {crc32, deflateRawSync} from 'node:zlib'
import {beforeAll, describe, expect, test} from 'vitest'

/** @typedef {ReturnType<typeof import('../ext/js/dictionary/term-bank-wasm-parser.js').copyWasmBackedColumnChunkForWorker>} Chunk */
/** @typedef {[string, string, string, string, number, string[][], number, string]} TermRow */
/** @typedef {'none'|'allocation'|'fused-growth'} Fault */
/** @typedef {{allocations: {inflate: number, size: number, pointer: number}[], inflations: {deferred: number, result: number}[], fused: {capacity: number, mask: number, nativeResult: number, result: number}[], crc: number[], posts: {type: string, id?: number}[]}} Trace */
/** @typedef {{type: string, id?: number, error?: {name: string, message: string}, rowCount?: number, chunk?: Chunk|null, profile?: {maxDenseFormMetaCapacity?: number, maxCompressedRetryInputBytes?: number, sourceCompressedBytes?: number}, trace?: Trace}} Reply */

const stockCapacity = 20_000 // Two sources at 10,000 metadata rows per source.
const metaRowBytes = 17 * 4
const escapedKeyBit = 2
const parseId = 7
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const workerUrl = new URL('../ext/js/dictionary/term-bank-wasm-parser-worker.js', import.meta.url).href
/** @type {WebAssembly.Module} */
let wasmModule
/** @type {Uint8Array<ArrayBuffer>} */
let wasmBytes

beforeAll(async () => {
    wasmBytes = Uint8Array.from(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)))
    wasmModule = await WebAssembly.compile(wasmBytes)
})


/**
 * Copy the shipped parser and lower only its declared shared memory maximum.
 * Keeping the maximum's LEB width leaves every code and data section untouched.
 * @param {Uint8Array} input
 * @param {number} maxPages
 * @returns {Uint8Array}
 */
function capParserMemory(input, maxPages) {
    const bytes = Uint8Array.from(input)
    let cursor = 8
    const readU32 = () => {
        let value = 0
        for (let shift = 0; shift <= 28 && cursor < bytes.length; shift += 7) {
            const byte = bytes[cursor++]
            value += (byte & 127) * 2 ** shift
            if (byte < 128) { return value }
        }
        throw new Error('Invalid parser module section encoding')
    }
    while (cursor < bytes.length) {
        const section = bytes[cursor++]
        const length = readU32()
        const end = cursor + length
        if (section !== 5) {
            cursor = end
            continue
        }
        expect(readU32()).toBe(1)
        expect(readU32()).toBe(3) // Shared memory with a declared maximum.
        const minimum = readU32()
        const offset = cursor
        const oldMaximum = readU32()
        expect(cursor).toBe(end)
        expect(maxPages).toBeGreaterThanOrEqual(minimum)
        expect(maxPages).toBeLessThan(oldMaximum)
        expect(maxPages).toBeLessThan(128 ** (cursor - offset))
        for (let i = offset; i < cursor; ++i) {
            bytes[i] = (maxPages & 127) | (i + 1 < cursor ? 128 : 0)
            maxPages >>>= 7
        }
        return bytes
    }
    throw new Error('Parser module has no memory section')
}

/**
 * The same compact form grammar occurs throughout both banks. Sparse whitespace
 * outside all three sample windows makes the conservative hint larger than
 * 20,000 even though the stock metadata allocation can hold every row.
 * @param {object} [settings]
 * @param {boolean} [settings.deferCrc]
 * @param {boolean} [settings.badCrc]
 * @param {boolean} [settings.badDeflate]
 * @param {boolean} [settings.changed]
 * @returns {{rows: TermRow[], sourceBuffers: ArrayBuffer[], sourceMetadata: {compressionMethod: number, compressedSize: number, uncompressedSize: number, signature: number, filename: string}[]}}
 */
function fixture({deferCrc = false, badCrc = false, badDeflate = false, changed = false} = {}) {
    /** @type {TermRow[]} */
    const rows = []
    const sourceBuffers = []
    const sourceMetadata = []
    const padding = ' '.repeat(deferCrc ? 1024 * 1024 : 128 * 1024)
    for (let bank = 0; bank < 2; ++bank) {
        const serialized = []
        for (let i = 0; i < 9500; ++i) {
            /** @type {TermRow} */
            const row = [
                i === 9000 ? 'form"escaped' : 'form-' + (i % 9),
                i % 2 === 0 ? '' : 'reading-' + (i % 5),
                '',
                '',
changed && bank === 1 ? 3 : 0,
[['headword-' + ((i + bank) % 7)]],
1 + bank * 10 + i % 5,
'',
            ]
            rows.push(row)
            serialized.push((i === 2400 || i === 7100 ? padding : '') + JSON.stringify(row))
        }
        const raw = encoder.encode('[' + serialized.join(',') + ']')
        // BTYPE=3 is an invalid raw DEFLATE block.
        const packed = badDeflate && bank === 1 ? Uint8Array.of(7) : Uint8Array.from(deflateRawSync(raw))
        const signature = crc32(raw)
        sourceBuffers.push(packed.buffer)
        sourceMetadata.push({
            compressionMethod: 8,
            compressedSize: packed.byteLength,
            uncompressedSize: raw.byteLength,
            signature: badCrc && bank === 0 ? (signature ^ 1) >>> 0 : signature,
            filename: 'term_bank_' + (bank + 1) + '.json',
        })
    }
    return {rows, sourceBuffers, sourceMetadata}
}

/**
 * Receives the real module in the real worker message handler. The replacement
 * instantiate only wraps exports in this worker and forwards every call that
 * has no injected fault. The underlying heap, CRC, parser and transfer are real.
 * @param {Fault} fault
 * @returns {Worker}
 */
function createWorker(fault) {
    const source = [
        "import {parentPort} from 'node:worker_threads'",
        'const fault = ' + JSON.stringify(fault),
        'const instantiate = WebAssembly.instantiate.bind(WebAssembly)',
        'const trace = {allocations: [], inflations: [], fused: [], crc: [], posts: []}',
        'let allocationsSinceInflate = -1',
        'WebAssembly.instantiate = async (module, imports) => {',
        '    const instance = await instantiate(module, imports)',
        '    const wasm = instance.exports',
        '    if (typeof wasm?.inflate_and_join_term_banks !== "function") return instance',
        '    return {exports: {',
        '        ...wasm,',
        '        inflate_and_join_term_banks: (...args) => {',
        '            const result = wasm.inflate_and_join_term_banks(...args)',
        '            trace.inflations.push({deferred: args[11], result})',
        '            allocationsSinceInflate = result >= 0 ? 0 : -1',
        '            return result',
        '        },',
        '        wasm_alloc: size => {',
        '            if (allocationsSinceInflate < 0) return wasm.wasm_alloc(size)',
        '            ++allocationsSinceInflate',
        '            // Prefix reservation, metadata, content metadata, then hash table.',
        "            const fail = fault === 'allocation' && trace.inflations.length === 1 && allocationsSinceInflate === 4",
        '            const pointer = fail ? 0 : wasm.wasm_alloc(size)',
        '            trace.allocations.push({inflate: trace.inflations.length, size, pointer})',
        '            return pointer',
        '        },',
        '        parse_and_encode_term_bank_token_binary_dedup: (...args) => {',
        '            const nativeResult = wasm.parse_and_encode_term_bank_token_binary_dedup(...args)',
        "            const result = fault === 'fused-growth' && trace.fused.length === 0 ? -2 : nativeResult",
        '            trace.fused.push({capacity: args[3], mask: args[29], nativeResult, result})',
        '            return result',
        '        },',
        '        verify_term_bank_source_crcs: (...args) => {',
        '            const result = wasm.verify_term_bank_source_crcs(...args)',
        '            trace.crc.push(result)',
        '            return result',
        '        },',
        '    }}',
        '}',
        'globalThis.self = {',
        "    addEventListener: (_, listener) => parentPort.on('message', data => {",
        "        if (data.type === 'observe') parentPort.postMessage({type: 'trace', trace})",
        '        else listener({data})',
        '    }),',
        '    postMessage: (data, transfer = []) => {',
        '        trace.posts.push({type: data.type, id: data.id})',
        '        parentPort.postMessage(data, transfer)',
        '    },',
        '}',
        'await import(' + JSON.stringify(workerUrl) + ')',
        "parentPort.postMessage({type: 'loaded'})",
    ].join('\n')
    return new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)))
}

/**
 * @param {Worker} worker
 * @param {object|null} message
 * @param {ArrayBuffer[]} [transfer]
 * @returns {Promise<Reply>}
 */
function receive(worker, message, transfer = []) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            reject(new Error('Term-bank worker request timed out'))
        }, 6500)
        const cleanup = () => {
            clearTimeout(timer)
            worker.off('message', onMessage)
            worker.off('error', onError)
        }
        /** @param {Reply} reply */
        const onMessage = (reply) => {
            cleanup()
            resolve(reply)
        }
        /** @param {Error} error */
        const onError = (error) => {
            cleanup()
            reject(error)
        }
        worker.once('message', onMessage)
        worker.once('error', onError)
        if (message !== null) { worker.postMessage(message, transfer) }
    })
}

/**
 * @param {Fault} fault
 * @param {ReturnType<typeof fixture>} source
 * @param {WebAssembly.Module} [module]
 * @param {object} [optionsOverride]
 * @returns {Promise<{reply: Reply, trace: Trace}>}
 */
async function parse(fault, {sourceBuffers, sourceMetadata}, module = wasmModule, optionsOverride = {}) {
    const worker = createWorker(fault)
    try {
        expect((await receive(worker, null)).type).toBe('loaded')
        expect(await receive(worker, {type: 'initialize', module})).toEqual({type: 'ready'})
        const reply = await receive(worker, {
            type: 'parse',
            id: parseId,
            version: 3,
            sourceBuffers,
            sourceMetadata,
            options: {
                emitTermByteLists: false,
                computeContentHashes: true,
                emitContentSlab: true,
                emitTokenBinaryContent: true,
                validateGlossaryTypes: true,
                ownContentBytes: true,
                ...optionsOverride,
            },
        }, sourceBuffers)
        const observation = await receive(worker, {type: 'observe'})
        expect(observation.type).toBe('trace')
        const {trace} = observation
        if (!trace) { throw new Error('Missing worker trace') }
        expect(trace.posts.filter(({id}) => id === parseId)).toEqual([{type: reply.type, id: parseId}])
        expect(reply.id).toBe(parseId)
        return {reply, trace}
    } finally {
        await worker.terminate()
    }
}

/**
 * Check decoded keys and row columns against source. Compare encoded content at
 * each row's resolved span, independent of native dedup IDs and slab layout.
 * @param {Reply} reply
 * @param {TermRow[]} rows
 * @returns {string[]}
 */
function logicalContents(reply, rows) {
    expect(reply.type, JSON.stringify(reply.error)).toBe('result')
    expect(reply.rowCount).toBe(rows.length)
    const {chunk} = reply
    if (!chunk?.contentMetaList || !chunk.contentBytesBuffer) { throw new Error('Missing result content') }
    expect(chunk.rowCount).toBe(rows.length)
    const {termRecordPreinternedPlan: plan, contentMetaList, contentBytesBuffer} = chunk
    let keyOffset = 0
    const keys = Array.from(plan.stringLengths, (length) => {
        const key = decoder.decode(plan.stringsBuffer.subarray(keyOffset, keyOffset + length))
        keyOffset += length
        return key
    })
    expect(keyOffset).toBe(plan.stringsBuffer.byteLength)
    expect(Array.from(plan.expressionIndexes, (id) => keys[id])).toEqual(rows.map((row) => row[0]))
    expect(Array.from(plan.readingIndexes, (id) => keys[id])).toEqual(rows.map((row) => row[1] || row[0]))
    expect([...chunk.readingEqualsExpressionList]).toEqual(rows.map((row) => Number(row[1] === '' || row[1] === row[0])))
    expect([...chunk.scoreList]).toEqual(rows.map((row) => row[4]))
    expect([...chunk.sequenceList]).toEqual(rows.map((row) => row[6]))
    /** @type {Map<number, string>} */
    const digests = new Map()
    return rows.map((_, i) => {
        const meta = (chunk.contentMetaByUniqueIndex ? (chunk.contentUniqueIndexList?.[i] ?? -1) : i) * 4
        let digest = digests.get(meta)
        if (typeof digest === 'undefined') {
            const offset = contentMetaList[meta] + (chunk.contentBytesBaseOffset ?? 0)
            const length = contentMetaList[meta + 1]
            if (!Number.isSafeInteger(offset) || length <= 0 || offset + length > contentBytesBuffer.byteLength) {
                throw new Error('Invalid emitted content coordinates')
            }
            digest = createHash('sha256').update(contentBytesBuffer.subarray(offset, offset + length)).digest('hex')
            digests.set(meta, digest)
        }
        return digest
    })
}

/**
 * @param {Trace} trace
 * @returns {number}
 */
function expectInjectedAllocation(trace) {
    const [reservation, metadata, contentMetadata, failure] = trace.allocations
    expect(reservation.pointer).toBeGreaterThan(0)
    expect(metadata.pointer).toBeGreaterThan(0)
    expect(contentMetadata.pointer).toBeGreaterThan(0)
    expect(failure.pointer).toBe(0)
    expect(failure.inflate).toBe(1)
    return metadata.size / metaRowBytes
}

describe('dense compressed term-bank worker resource recovery', () => {
    test.each(/** @type {const} */ (['allocation', 'fused-growth']))('reinflates and emits one stock result after %s exhaustion', async (fault) => {
        const control = fixture()
        const baseline = await parse('none', control)
        expect(baseline.trace.inflations).toHaveLength(1)
        expect(baseline.trace.fused).toHaveLength(1)
        expect(baseline.reply.profile?.maxDenseFormMetaCapacity).toBeGreaterThan(stockCapacity)
        expect(baseline.reply.profile?.maxCompressedRetryInputBytes).toBe(control.sourceMetadata.reduce((total, source) => total + source.compressedSize, 0))
        const [dense] = baseline.trace.fused
        expect(dense.capacity).toBeGreaterThan(stockCapacity)
        expect(dense.mask & escapedKeyBit).toBe(escapedKeyBit)
        expect(dense.result).toBeGreaterThanOrEqual(0)
        const input = fixture()
        const {reply, trace} = await parse(fault, input)
        expect(trace.inflations).toEqual([baseline.trace.inflations[0], baseline.trace.inflations[0]])
        if (fault === 'allocation') {
            expect(expectInjectedAllocation(trace)).toBe(dense.capacity)
            expect(trace.fused).toHaveLength(1)
        } else {
            expect(trace.fused).toHaveLength(2)
            expect(trace.fused[0]).toEqual({...dense, result: -2})
        }
        const stock = trace.fused.at(-1)
        expect(stock?.capacity).toBe(stockCapacity)
        expect((stock?.mask ?? escapedKeyBit) & escapedKeyBit).toBe(0)
        expect(logicalContents(reply, input.rows)).toEqual(logicalContents(baseline.reply, control.rows))
    }, 15_000)

    test.each(/** @type {const} */ (['allocation', 'fused-growth']))('keeps deferred CRC failure ahead of %s recovery', async (fault) => {
        const {reply, trace} = await parse(fault, fixture({deferCrc: true, badCrc: true}))
        expect(reply.type).toBe('parse-error')
        expect(reply.error?.name).toBe('DictionarySourceIntegrityError')
        expect(reply.error?.message).toContain('ZIP CRC32')
        expect(trace.inflations.map(({deferred}) => deferred)).toEqual([1])
        expect(trace.inflations[0].result).toBeGreaterThan(0)
        expect(trace.crc).toEqual([-4])
        if (fault === 'allocation') {
            expect(expectInjectedAllocation(trace)).toBeGreaterThan(stockCapacity)
            expect(trace.fused).toHaveLength(0)
        } else {
            expect(trace.fused).toHaveLength(1)
            expect(trace.fused[0].capacity).toBeGreaterThan(stockCapacity)
            expect(trace.fused[0].result).toBe(-2)
        }
    }, 12_000)

    test('reports the earlier bank CRC before a later invalid DEFLATE bank', async () => {
        const {reply, trace} = await parse('allocation', fixture({deferCrc: true, badCrc: true, badDeflate: true}))
        expect(reply.type).toBe('parse-error')
        expect(reply.error?.name).toBe('DictionarySourceIntegrityError')
        expect(reply.error?.message).toContain('ZIP CRC32')
        expect(trace.inflations).toEqual([{deferred: 1, result: -2}, {deferred: 0, result: -4}])
        expect(trace.fused).toEqual([])
        expect(trace.allocations).toEqual([])
    }, 12_000)

    test('uses stock capacity and does not retry a changed bank shape', async () => {
        const input = fixture({changed: true})
        const normal = await parse('none', input)
        expect(normal.trace.inflations).toHaveLength(1)
        expect(normal.trace.fused).toHaveLength(1)
        expect(normal.trace.fused[0].capacity).toBe(stockCapacity)
        expect(normal.trace.fused[0].mask & escapedKeyBit).toBe(0)
        expect(normal.reply.profile?.maxDenseFormMetaCapacity).toBe(0)
        expect(normal.reply.profile?.maxCompressedRetryInputBytes).toBe(0)
        expect(logicalContents(normal.reply, input.rows)).toHaveLength(input.rows.length)
        const {reply, trace} = await parse('allocation', fixture({changed: true}))
        expect(reply.type).toBe('parse-error')
        expect(reply.error?.name).toBe('TermBankWasmResourceError')
        expect(trace.inflations).toHaveLength(1)
        expect(trace.fused).toHaveLength(0)
        expect(expectInjectedAllocation(trace)).toBe(stockCapacity)
    }, 15_000)

    test('recovers when the production allocator reaches a real WASM memory maximum', async () => {
        const control = fixture()
        const baseline = await parse('none', control)
        // The fixture needs about 198 pages for dense fused allocation and
        // about 156 for the stock one. Keep a margin on both sides.
        const module = await WebAssembly.compile(capParserMemory(wasmBytes, 180))
        const input = fixture()
        const {reply, trace} = await parse('none', input, module)
        expect(trace.inflations).toHaveLength(2)
        const firstFailure = trace.allocations.findIndex(({pointer}) => pointer === 0)
        expect(firstFailure).toBeGreaterThan(3)
        expect(trace.allocations[firstFailure].inflate).toBe(1)
        expect(trace.allocations.some(({inflate, pointer}) => inflate === 2 && pointer === 0)).toBe(false)
        expect(trace.fused).toHaveLength(1)
        expect(trace.fused[0].capacity).toBe(stockCapacity)
        expect(trace.fused[0].mask & escapedKeyBit).toBe(0)
        expect(logicalContents(reply, input.rows)).toEqual(logicalContents(baseline.reply, control.rows))
    }, 15_000)

    test.each([
        ['content slab disabled', {emitContentSlab: false}],
        ['token-binary content disabled', {emitTokenBinaryContent: false}],
        ['content hashes disabled', {computeContentHashes: false}],
        ['fused parser skipped', {experimentalSkipFusedParse: true}],
    ])('drops retry input when fused parsing is unavailable (%s)', async (_name, optionsOverride) => {
        const {reply, trace} = await parse('none', fixture(), wasmModule, optionsOverride)
        expect(reply.type).toBe('result')
        expect(reply.rowCount).toBe(19_000)
        expect(reply.profile?.maxDenseFormMetaCapacity).toBe(0)
        expect(reply.profile?.maxCompressedRetryInputBytes).toBe(0)
        expect(trace.inflations).toHaveLength(1)
        expect(trace.fused).toHaveLength(0)
    }, 15_000)
})
