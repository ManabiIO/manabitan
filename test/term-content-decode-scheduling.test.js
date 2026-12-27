/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {afterEach, expect, test, vi} from 'vitest'
import {encodeRawTermContentBlockReference} from '../ext/js/dictionary/raw-term-content.js'
import {TermContentBlockStore} from '../ext/js/dictionary/term-content-block-store.js'
import * as zstd from '../ext/js/dictionary/zstd-term-content.js'

afterEach(() => { vi.restoreAllMocks() })

test('balances one worker without expanding local two-frame or oversized jobs', () => {
    const pick = zstd.selectLocalDecodeIndex
    expect(pick([7, 15, 4, 19], 1)).toBe(3)
    expect(pick([7, 15, 4, 19], 2)).toBe(2)
    expect(pick([7, 4], 1)).toBe(1)
    expect(pick([20, 1, 3], 1)).toBe(2)
    expect(pick([5000000, 3000000, 4000000], 1)).toBe(1)
    expect(pick([5000000, 3000000, 1, 2097152], 1)).toBe(3)
})

test('balances one worker across multiple frames using LPT without oversized local jobs', () => {
    const pickMany = zstd.selectLocalDecodeIndices
    expect([...pickMany([1048578, 1048602, 931277, 855796], 1)].sort((a, b) => a - b)).toEqual([0, 2])
    expect([...pickMany([300000, 600000, 100000, 800000], 1)].sort((a, b) => a - b)).toEqual([0, 1])
    expect([...pickMany([300000, 600000, 100000, 800000], 2)]).toEqual([2])
    expect([...pickMany([5000000, 3000000, 4000000], 1)]).toEqual([1])
    expect([...pickMany([], 1)]).toEqual([])
})

test.each([1, 2])('dispatches direct reads to %i workers and returns requests in input order', async (workers) => {
    const sizes = [300000, 600000, 100000, 800000]
    const refs = sizes.map((size, i) => encodeRawTermContentBlockReference(1000 + i * 100, 64, size, 0, 16))
    const store = {
        readSlicesDetailed: async (/** @type {{offset: number}[]} */ spans) => spans.map(({offset}) => ({status: 'ok', bytes: refs[offset / 100]})),
        tryReadDirectColdSpanFromFile: async (/** @type {number} */ offset) => new Uint8Array(64).fill((offset - 1000) / 100),
    }
    const reader = new TermContentBlockStore(/** @type {import('../ext/js/dictionary/term-content-opfs-store.js').TermContentOpfsStore} */ (/** @type {unknown} */ (store)))
    vi.spyOn(zstd, 'getReadyTermContentDecodeWorkerCount').mockReturnValue(workers)
    const decode = (/** @type {Uint8Array} */ bytes) => new Uint8Array(sizes[bytes[0]]).fill(bytes[0])
    const local = vi.spyOn(zstd, 'decompressEnvelopedTermContentZstd').mockImplementation(decode)
    const remote = vi.spyOn(zstd, 'dispatchTermContentZstdDecodeWorker').mockImplementation(async ({content}) => ({status: 'fulfilled', value: decode(content)}))
    const results = await reader.readDetailedBatch(sizes.map((_, i) => ({contentOffset: i * 100, contentLength: 16, contentDictName: 'raw-block-v1:jmdict'})))
    if (workers === 1) {
        expect(remote).toHaveBeenCalledTimes(2)
        expect(local).toHaveBeenCalledTimes(2)
        expect(local.mock.calls.map((call) => call[0][0]).sort((a, b) => a - b)).toEqual([0, 1])
    } else {
        expect(remote).toHaveBeenCalledTimes(3)
        expect(local).toHaveBeenCalledOnce()
        expect(local.mock.calls[0][0][0]).toBe(2)
    }
    expect(results.map((r) => (r.status === 'ok' ? r.bytes[0] : r.status))).toEqual([0, 1, 2, 3])
})

test('batch transfer preserves aliased frames and settles every job on a truncated reply', async () => {
    const {readFile} = await import('node:fs/promises')
    const module = await WebAssembly.compile(await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url)))
    let shortReply = false
    class DecodeWorker extends EventTarget {
        /**
         * @param {{type: string, id: number, items: {content: Uint8Array}[]}} msg
         * @param {ArrayBuffer[]} transfer
         */
        postMessage(msg, transfer) {
            if (msg.type === 'initialize') {
                this.dispatchEvent(new MessageEvent('message', {data: {type: 'ready'}}))
                return
            }
            const {items} = structuredClone(msg, {transfer})
            const results = shortReply ? [] : items.map(({content}) => ({decoded: zstd.decompressTermContentZstd(content, null).buffer}))
            this.dispatchEvent(new MessageEvent('message', {data: {id: msg.id, results}}))
        }
    }
    await zstd.initializeTermContentZstd({module, dictionary: new Uint8Array(0)}, {prewarmWorkers: false})
    vi.stubGlobal('Worker', DecodeWorker)
    try {
        zstd.prewarmTermContentDecodeWorkers()
        expect(zstd.getReadyTermContentDecodeWorkerCount()).toBeGreaterThan(0)
        const raw = new Uint8Array(128).fill(3)
        const content = zstd.compressTermContentZstd(raw, null, 1)
        const run = () => zstd.decompressTermContentZstdBatchParallel(Array.from({length: 10}, () => (
            {content, dictName: null, verifyEnvelope: false, transfer: true}
        )))
        const valid = await run()
        expect(valid).toHaveLength(10)
        for (const item of valid) { expect(item).toEqual({status: 'fulfilled', value: raw}) }
        shortReply = true
        const incomplete = await run()
        expect(incomplete).toHaveLength(10)
        expect(incomplete.some((item) => item.status === 'rejected')).toBe(true)
        for (const item of incomplete) { expect(item.status).toMatch(/^(fulfilled|rejected)$/) }
    } finally {
        vi.unstubAllGlobals()
    }
})
