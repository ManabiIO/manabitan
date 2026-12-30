/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {readFile} from 'node:fs/promises'
import {BlobReader, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter} from '@zip.js/zip.js'
import {afterEach, describe, expect, test, vi} from 'vitest'
import {startSmallSourceZipMediaWorker, startSourceZipMediaPreparation} from '../ext/js/dictionary/source-zip-media-preparation.js'
import {validatePackedSourceZipMediaSlice} from '../ext/js/dictionary/source-zip-media-slice-validator.js'
import {setMediaWasmModule} from '../ext/js/dictionary/zip-media-wasm-validator.js'

afterEach(() => { vi.unstubAllGlobals() })

function stubMediaWorker() {
    const terminate = vi.fn()
    /** @type {(message: {data: unknown}) => void} */
    let deliver = (_message) => { throw new Error('Missing worker handler') }
    const postMessage = vi.fn()
    vi.stubGlobal('Worker', class {
        /** @param {(message: {data: unknown}) => void} handler */
        set onmessage(handler) { deliver = handler }
        get onmessage() { return deliver }
        postMessage = postMessage
        terminate = terminate
    })
    return {terminate, postMessage, send: (/** @type {unknown} */ data) => deliver({data})}
}

function startSmallPack() {
    const worker = stubMediaWorker()
    const task = startSmallSourceZipMediaWorker(new Blob([new Uint8Array(200)]), [
        {filename: 'b.png', mediaType: 'image/png', offset: 50, compressedSize: 2, uncompressedSize: 8, compressionMethod: 8, signature: 2},
        {filename: 'a.png', mediaType: 'image/png', offset: 0, compressedSize: 2, uncompressedSize: 2, compressionMethod: 0, signature: 1},
    ], null, () => false)
    if (task === null) { throw new Error('Expected a small pack task') }
    const value = {
        packedOffsets: new Float64Array([0, 2]),
        packedLengths: new Uint32Array([2, 2]),
        uncompressedLengths: new Uint32Array([2, 8]),
        compressionMethods: new Uint8Array([0, 8]),
        signatures: new Uint32Array([1, 2]),
    }
    return {...worker, task, value}
}

describe('speculative ZIP media worker replies', () => {
    test('ignores queued staging callbacks after cancellation', async () => {
        const {send, terminate} = stubMediaWorker()
        const onRange = vi.fn()
        const onDirect = vi.fn()
        const task = startSourceZipMediaPreparation(new Blob(), () => false, onRange, null, false, true, false, null, {onDirectPayloadRange: onDirect})
        if (task === null) { throw new Error('Expected a media task') }
        task.cancel()
        send({type: 'payload-range', offset: 0, bytes: Uint8Array.of(1)})
        send({type: 'payload-range-direct', offset: 0, size: 1})
        await expect(task.result).resolves.toBeNull()
        expect(onRange).not.toHaveBeenCalled()
        expect(onDirect).not.toHaveBeenCalled()
        expect(terminate).toHaveBeenCalledOnce()
    })

    test.each(['result', 'slice-result'])('falls back immediately for a missing %s value', async (type) => {
        const {send, terminate} = stubMediaWorker()
        const task = type === 'result' ?
            startSourceZipMediaPreparation(new Blob(), () => false) :
            startSmallSourceZipMediaWorker(new Blob(), [
                {filename: 'a.png', mediaType: 'image/png', offset: 0, compressedSize: 2, uncompressedSize: 2, compressionMethod: 0, signature: 1},
            ], null, () => false)
        if (task === null) { throw new Error('Expected a media task') }
        try {
            send({type})
            expect(terminate).toHaveBeenCalledOnce()
            await expect(task.result).resolves.toBeNull()
        } finally {
            task.cancel()
        }
    })

    test('accepts transferred output from the real ZIP validator for stored, expanded and compressed media', async () => {
        const wasm = await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)))
        setMediaWasmModule(wasm)
        const writer = new ZipWriter(new Uint8ArrayWriter(), {dataDescriptor: false})
        await writer.add('stored.png', new Uint8ArrayReader(Uint8Array.of(1, 2)), {level: 0, useWebWorkers: false})
        await writer.add('tiny.png', new Uint8ArrayReader(Uint8Array.of(3)), {level: 6, useWebWorkers: false})
        await writer.add('large.png', new Uint8ArrayReader(new Uint8Array(512)), {level: 6, useWebWorkers: false})
        const archive = new Blob([await writer.close()])
        const reader = new ZipReader(new BlobReader(archive))
        try {
            const entries = (await reader.getEntries()).map(({filename, offset, compressedSize, uncompressedSize, compressionMethod, signature}) => ({
                filename,
                offset,
                compressedSize,
                uncompressedSize,
                signature,
                compressionMethod: /** @type {0|8} */ (compressionMethod),
                mediaType: 'image/png',
            }))
            const {send, postMessage} = stubMediaWorker()
            const task = startSmallSourceZipMediaWorker(archive, entries, wasm, () => false)
            if (task === null) { throw new Error('Expected a small pack task') }
            try {
                const [message, transfer] = /** @type {[{request: Parameters<typeof validatePackedSourceZipMediaSlice>[0]}, Transferable[]]} */ (postMessage.mock.calls[0])
                const request = structuredClone(message.request, {transfer})
                const value = await validatePackedSourceZipMediaSlice(request, void 0, (offset, bytes) => {
                    send({type: 'slice-range', offset, bytes})
                })
                send({type: 'slice-result', value})
                const result = await task.result
                expect(result?.compressionMethods).toEqual(Uint8Array.of(0, 0, 8))
                expect(result?.payloadBytes.slice(0, 3)).toEqual(Uint8Array.of(1, 2, 3))
            } finally {
                task.cancel()
            }
        } finally {
            await reader.close()
        }
    })

    test('assembles disjoint out-of-order ranges in archive order', async () => {
        const {task, value, send} = startSmallPack()
        send({type: 'slice-range', offset: 2, bytes: Uint8Array.of(3, 4)})
        send({type: 'slice-range', offset: 0, blob: new Blob([Uint8Array.of(1, 2)])})
        send({type: 'slice-result', value})
        await expect(task.result).resolves.toMatchObject({filenames: ['a.png', 'b.png'], payloadBytes: Uint8Array.of(1, 2, 3, 4)})
    })

    test('rejects overlapping ranges even when their lengths sum to the expected size', async () => {
        const {task, value, send} = startSmallPack()
        send({type: 'slice-range', offset: 0, bytes: Uint8Array.of(1, 2)})
        send({type: 'slice-range', offset: 1, bytes: Uint8Array.of(3, 4)})
        send({type: 'slice-result', value})
        await expect(task.result).resolves.toBeNull()
    })

    test.each(/** @type {const} */ (['packedOffsets', 'packedLengths', 'uncompressedLengths', 'compressionMethods', 'signatures']))('rejects stale %s before slicing media bytes', async (field) => {
        const {task, value, send} = startSmallPack()
        send({type: 'slice-range', offset: 0, bytes: Uint8Array.of(1, 2, 3, 4)})
        value[field][1] = 0
        send({type: 'slice-result', value})
        await expect(task.result).resolves.toBeNull()
    })
})
