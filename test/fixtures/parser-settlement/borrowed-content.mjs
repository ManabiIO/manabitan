/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */
import assert from 'node:assert/strict'
import {readFile, realpath, writeFile} from 'node:fs/promises'
import {dirname, resolve} from 'node:path'
import {setImmediate as turn} from 'node:timers/promises'
import {Worker as ThreadWorker} from 'node:worker_threads'
import {crc32, deflateRawSync} from 'node:zlib'
import * as parser from '../../../ext/js/dictionary/term-bank-wasm-parser.js'
import {takeOwnedTermContent} from '../../../ext/js/dictionary/term-content-ownership.js'
import {peekBorrowedTermContent, takeBorrowedTermContent} from '../../../ext/js/dictionary/term-content-borrowed-lease.js'

assert.ok(process.argv[2], 'A fresh output file path is required')
const output = resolve(process.argv[2])
assert.equal(await realpath(dirname(output)), dirname(output))
const terminations = []
const unhandled = []
let disableSharedArrayBuffer = false
let forceOwnedWithoutProjection = false
let receive = (data, deliver) => deliver(data)
let parseRequests = 0
process.on('unhandledRejection', (error) => unhandled.push(String(error)))
class BrowserWorker extends EventTarget {
    constructor(url) {
        super()
        this.worker = new ThreadWorker(new URL('worker-node.mjs', import.meta.url), {
            workerData: {url: url.href, disableSharedArrayBuffer},
        })
        this.worker.on('message', (data) => receive(data, (value) => this.dispatchEvent(new MessageEvent('message', {data: value}))))
        this.worker.on('error', (error) => {
            const event = new Event('error')
            Object.defineProperty(event, 'message', {value: error.message})
            this.dispatchEvent(event)
        })
        this.worker.on('messageerror', () => this.dispatchEvent(new MessageEvent('messageerror')))
    }

    postMessage(data, transfer) {
        if (data.type === 'parse') {
            ++parseRequests
            if (forceOwnedWithoutProjection) {
                // Exercise the direct worker contract independently of the
                // public parser's large-projected admission implication.
                data = {...data, options: {...data.options, projectImagePaths: false, ownContentBytes: true}}
            }
        }
        this.worker.postMessage(data, transfer)
    }

    terminate() { terminations.push(this.worker.terminate()) }
}
globalThis.Worker = BrowserWorker
Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {hardwareConcurrency: 4, deviceMemory: 8}})
parser.setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../../../ext/lib/term-bank-parser.wasm', import.meta.url))))
const encoder = new TextEncoder()
const options = {computeContentHashes: true,
    emitContentSlab: true,
    emitTokenBinaryContent: true,
    emitTermByteLists: false,
    prepareLookupIndexes: true,
    validateGlossaryTypes: true,
    projectImagePaths: true,
    mediaHintFastScan: true,
    experimentalNativeEscapedKeys: false}
const workerCount = parser.getParallelTermBankParserWorkerCount(options)
const defer = () => {
    let resolvePromise
    const promise = new Promise((resolveValue) => { resolvePromise = resolveValue })
    return {promise, resolve: () => resolvePromise()}
}
async function waitFor(promise) {
    let timer
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Borrowed worker schedule timed out')), 5000)
        })])
    } finally { clearTimeout(timer) }
}
function bank(index, repeated = false, compact = false, unescaped = false) {
    const glossary = [{type: 'image', path: `image-${index}.png`}, (compact ? 'short' : 'x'.repeat(2048)) + index]
    const rows = Array.from({length: repeated ? 40 : 1}, (_, row) => [`word-${index}-${row}`, '', '', '', index, glossary, row + 1, ''])
    // Large projected admission must continue enabling native escaped-key parsing.
    const json = JSON.stringify(rows)
    return unescaped ? json : json.replaceAll('"type":', '"ty\\u0070e":')
}
function compressedSources(banks) {
    return banks.map((json) => {
        const raw = encoder.encode(json)
        const bytes = Uint8Array.from(deflateRawSync(raw))
        return {bytes, compressionMethod: 8, compressedSize: bytes.length, uncompressedSize: raw.length, signature: crc32(raw)}
    })
}
function independentFields(chunk) {
    const {contentBytesBuffer, releaseBorrowedContent, ...fields} = chunk
    void contentBytesBuffer
    void releaseBorrowedContent
    return fields
}
const cases = []
async function runCase(name, run) {
    try {
        await run()
        cases.push({name, passed: true})
    } catch (error) {
        cases.push({name, passed: false, error: String(error), stack: error.stack})
    } finally {
        receive = (data, deliver) => deliver(data)
        disableSharedArrayBuffer = false
        forceOwnedWithoutProjection = false
        await parser.disposeParallelTermBankParser()
        await Promise.all(terminations.splice(0))
    }
}

for (const config of [
    {name: 'byte-heavy shared chunks wait for sink settlement', borrowed: true},
    {name: 'nonprojected byte-heavy chunks expose an active ordered lease', borrowed: true, unprojected: true},
    {name: 'claiming a witness leaves worker bytes pinned until sink settlement', borrowed: true, unprojected: true, claim: true},
    {name: 'repeated content retains private lookahead', repeated: true, borrowed: false},
    {name: 'compact cacheable content retains owned shared lookahead', compact: true, small: true, borrowed: false},
    {name: 'unavailable shared-buffer support retains private lookahead', noShared: true, borrowed: false},
    {name: 'forced ownership without image projection stays private', forceNonProjected: true, borrowed: false},
    {name: 'cancelled borrowed sinks cannot admit another group', borrowed: true, cancel: true},
    {name: 'failed borrowed sinks preserve the original failure', borrowed: true, fail: true},
]) {
    await runCase(config.name, async () => {
        disableSharedArrayBuffer = config.noShared === true
        forceOwnedWithoutProjection = config.forceNonProjected === true
        const sources = compressedSources(Array.from({length: 24}, (_, index) => bank(index, config.repeated, config.compact, config.unprojected)))
        const estimates = sources.map((source) => (config.small ? source.uncompressedSize : 24 * 1024 * 1024))
        const firstSink = defer()
        const finishSink = defer()
        const initialReady = defer()
        const expectedLead = config.borrowed ? workerCount : workerCount * 3
        const results = []
        const retained = []
        const leases = []
        let calls = 0
        let cancelled = false
        const original = new Error('Borrowed content sink failure witness')
        parseRequests = 0
        receive = (data, deliver) => {
            if (data.type === 'result') {
                results.push(data)
                if (results.length === expectedLead) { initialReady.resolve() }
            }
            deliver(data)
        }
        const outcome = parser.parseTermBankWithWasmColumnChunksParallelCompressedLazy(
            sources.map((source) => async () => source),
            estimates,
            3,
            async (chunk) => {
                ++calls
                assert.equal(typeof chunk.releaseBorrowedContent, config.borrowed ? 'function' : 'undefined')
                const source = chunk.contentBytesBuffer
                const release = chunk.releaseBorrowedContent
                leases.push({source, release})
                assert.equal(peekBorrowedTermContent(source, release), config.borrowed)
                if (config.borrowed) {
                    assert.equal(peekBorrowedTermContent(source.subarray(0), release), false)
                    assert.equal(peekBorrowedTermContent(source, () => release()), false)
                }
                if (config.claim) {
                    assert.equal(takeBorrowedTermContent(source, release), true)
                    assert.equal(takeBorrowedTermContent(source, release), false)
                    assert.equal(peekBorrowedTermContent(source, release), false)
                }
                assert.equal(takeOwnedTermContent(source), !config.borrowed)
                if (config.forceNonProjected || config.unprojected) {
                    assert.equal(chunk.projectedMedia, undefined)
                    assert.ok(chunk.mediaRows.length > 0)
                    assert.ok(chunk.mediaRows.every(({imagePaths}) => typeof imagePaths === 'undefined'))
                } else {
                    assert.equal(chunk.mediaRows.length, 0)
                    const {rowIndexes, pathEnds, paths, diagnosticKeys} = chunk.projectedMedia
                    assert.ok(rowIndexes.length > 0)
                    assert.equal(pathEnds.length, rowIndexes.length)
                    assert.equal(paths.length, rowIndexes.length)
                    assert.ok(pathEnds.every((end, index) => end === index + 1))
                    assert.ok(paths.every((path) => /^image-\d+\.png$/.test(path)))
                    assert.equal(diagnosticKeys.spans.length, rowIndexes.length * 4)
                }
                const fields = independentFields(chunk)
                retained.push({fields, snapshot: structuredClone(fields)})
                if (calls !== 1) { return }
                const originalContent = Uint8Array.from(chunk.contentBytesBuffer)
                firstSink.resolve()
                await finishSink.promise
                assert.deepEqual(chunk.contentBytesBuffer, originalContent, 'The parser must not reuse the active source lease')
                if (config.fail) { throw original }
            },
            {...options, projectImagePaths: config.unprojected ? false : options.projectImagePaths},
            () => cancelled,
        ).then(() => null, (error) => error)
        try {
            await waitFor(firstSink.promise)
            await waitFor(initialReady.promise)
            await turn()
            assert.equal(parseRequests, expectedLead)
            for (const result of results) {
                assert.equal(result.borrowsWorkerMemory, config.borrowed)
                assert.equal(result.ownsContentBytes, !config.borrowed)
                assert.equal(result.profile.experiments.experimentalNativeEscapedKeys, !config.small && !config.unprojected)
                assert.equal(result.chunk.contentBytesBuffer.buffer instanceof SharedArrayBuffer, config.borrowed || config.small === true)
            }
            cancelled = config.cancel === true
        } finally { finishSink.resolve() }
        const error = await outcome
        if (config.cancel) {
            assert.equal(error?.name, 'AbortError')
            assert.equal(calls, 1)
        } else if (config.fail) {
            assert.equal(error?.message, original.message)
            assert.equal(error?.stack, original.stack)
            assert.equal(calls, 1)
        } else {
            assert.equal(error, null)
            assert.ok(calls > workerCount)
        }
        for (const {source, release} of leases) {
            assert.equal(peekBorrowedTermContent(source, release), false, 'Every settled sink must revoke its witness')
            assert.equal(takeBorrowedTermContent(source, release), false)
        }
        for (const {fields, snapshot} of retained) {
            assert.deepEqual(fields, snapshot, 'Record, key and media snapshots must survive later parser reuse')
        }
    })
}

await runCase('peer parser failure releases waits without reusing active content', async () => {
    const sources = compressedSources(Array.from({length: 24}, (_, index) => (index === 1 ? '[,]' : bank(index))))
    const firstSink = defer()
    const failureDelivered = defer()
    const finishSink = defer()
    let calls = 0
    let activeSource
    let activeRelease
    receive = (data, deliver) => {
        if (data.type === 'parse-error') {
            void firstSink.promise.then(() => {
                deliver(data)
                failureDelivered.resolve()
            })
        } else { deliver(data) }
    }
    const outcome = parser.parseTermBankWithWasmColumnChunksParallelCompressedLazy(
        sources.map((source) => async () => source),
        sources.map(() => 24 * 1024 * 1024),
        3,
        async (chunk) => {
            ++calls
            assert.equal(typeof chunk.releaseBorrowedContent, 'function')
            activeSource = chunk.contentBytesBuffer
            activeRelease = chunk.releaseBorrowedContent
            assert.equal(peekBorrowedTermContent(activeSource, activeRelease), true)
            const originalContent = Uint8Array.from(chunk.contentBytesBuffer)
            firstSink.resolve()
            await finishSink.promise
            assert.deepEqual(chunk.contentBytesBuffer, originalContent)
        },
        options,
    ).then(() => null, (error) => error)
    try {
        await waitFor(failureDelivered.promise)
        await turn()
        assert.equal(peekBorrowedTermContent(activeSource, activeRelease), false, 'Peer failure must revoke directly consumed leases before the sink finishes')
        assert.equal(takeBorrowedTermContent(activeSource, activeRelease), false)
    } finally { finishSink.resolve() }
    const error = await outcome
    assert.ok(error instanceof Error)
    assert.match(error.message, /parse|JSON/i)
    assert.equal(calls, 1)
})

await runCase('early source consumption revokes the exact witness before parser reuse', async () => {
    const sources = compressedSources(Array.from({length: 24}, (_, index) => bank(index, false, false, true)))
    const firstSink = defer()
    const initialReady = defer()
    const finishSink = defer()
    const reused = defer()
    const retained = []
    const releases = new Set()
    let activeRelease
    let activeSource
    let calls = 0
    let results = 0
    parseRequests = 0
    receive = (data, deliver) => {
        if (data.type === 'result') {
            ++results
            if (results === workerCount) { initialReady.resolve() }
            if (results > workerCount) { reused.resolve() }
        }
        deliver(data)
    }
    const outcome = parser.parseTermBankWithWasmColumnChunksParallelCompressedLazy(
        sources.map((source) => async () => source),
        sources.map(() => 24 * 1024 * 1024),
        3,
        async (chunk) => {
            ++calls
            const source = chunk.contentBytesBuffer
            const release = chunk.releaseBorrowedContent
            assert.equal(typeof release, 'function')
            assert.equal(peekBorrowedTermContent(source, release), true)
            assert.equal(releases.has(release), false, 'Every borrowed result owns a fresh consumption callback')
            releases.add(release)
            const fields = independentFields(chunk)
            retained.push({fields, snapshot: structuredClone(fields)})
            if (calls !== 1) { return }
            activeSource = source
            activeRelease = release
            firstSink.resolve()
            await finishSink.promise
            assert.equal(peekBorrowedTermContent(source, release), false)
            assert.equal(takeBorrowedTermContent(source, release), false)
        },
        {...options, projectImagePaths: false},
    ).then(() => null, (error) => error)
    try {
        await waitFor(firstSink.promise)
        await waitFor(initialReady.promise)
        assert.equal(parseRequests, workerCount)
        activeRelease()
        activeRelease()
        assert.equal(peekBorrowedTermContent(activeSource, activeRelease), false)
        assert.equal(takeBorrowedTermContent(activeSource, activeRelease), false)
        await waitFor(reused.promise)
        assert.ok(parseRequests > workerCount, 'Consumption permits parser reuse before the current sink settles')
    } finally { finishSink.resolve() }
    assert.equal(await outcome, null)
    assert.ok(calls > workerCount)
    for (const {fields, snapshot} of retained) {
        assert.deepEqual(fields, snapshot, 'Keys, record columns and nonprojected media remain independent of released content')
    }
})

await turn()
const report = {node: process.version,
    cases,
    unhandled,
    passed: cases.filter((item) => item.passed).length,
    failed: cases.filter((item) => !item.passed).length}
await writeFile(output, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'})
console.log(JSON.stringify(report, null, 2))
if (report.failed > 0 || unhandled.length > 0) { process.exitCode = 1 }
