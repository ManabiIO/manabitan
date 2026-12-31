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
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {afterEach, describe, expect, test, vi} from 'vitest'
import {deferPromise} from '../ext/js/core/utilities.js'
import {
    computeGenerationMediaCrc,
    createGenerationMediaPathIndex,
    createGenerationMediaPathIndexWriter,
    DictionaryGenerationMediaStore,
    encodeGenerationMediaDescriptor,
    isGenerationMediaDescriptor,
    restrictGenerationMediaIndex,
} from '../ext/js/dictionary/dictionary-generation-media-store.js'

const GENERATION = '4b2f8d90-2a14-4f63-91c7-8d6a3e1b2c04'
const HEADER_BYTES = 512

/**
 * @returns {{files: Map<string, Uint8Array>, restore: () => void}}
 */
function installMockOpfs() {
    /** @type {Map<string, Uint8Array>} */
    const files = new Map()
    const makeHandle = (/** @type {string} */ name) => ({
        kind: 'file',
        name,
        async getFile() {
            const bytes = files.get(name)
            if (typeof bytes === 'undefined') {
                const err = new Error('Not found')
                err.name = 'NotFoundError'
                throw err
            }
            return new Blob([Uint8Array.from(bytes)])
        },
        async createWritable() {
            let buffer = new Uint8Array(0)
            let aborted = false
            const ensureSize = (/** @type {number} */ size) => {
                if (size <= buffer.byteLength) { return }
                const next = new Uint8Array(size)
                next.set(buffer)
                buffer = next
            }
            return {
                /** @param {Blob|{type: string, position?: number, data: Blob|Uint8Array}} chunk */
                async write(chunk) {
                    if (chunk instanceof Blob) {
                        buffer = new Uint8Array(await chunk.arrayBuffer())
                        return
                    }
                    const pos = chunk.position ?? 0
                    const src = chunk.data instanceof Blob ?
                        new Uint8Array(await chunk.data.arrayBuffer()) :
                        new Uint8Array(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength)
                    ensureSize(pos + src.byteLength)
                    buffer.set(src, pos)
                },
                async truncate(/** @type {number} */ size) {
                    if (size < buffer.byteLength) {
                        buffer = buffer.slice(0, size)
                    } else {
                        ensureSize(size)
                    }
                },
                async close() {
                    if (!aborted) { files.set(name, buffer) }
                },
                async abort() {
                    aborted = true
                },
            }
        },
    })
    const directory = {
        async getFileHandle(/** @type {string} */ name, /** @type {{create?: boolean}} */ options = {}) {
            if (!files.has(name) && options.create !== true) {
                const err = new Error('Not found')
                err.name = 'NotFoundError'
                throw err
            }
            return makeHandle(name)
        },
        async removeEntry(/** @type {string} */ name) {
            files.delete(name)
        },
    }
    const root = {
        async getDirectoryHandle() { return directory },
        async removeEntry() { files.clear() },
    }
    const originalStorage = navigator.storage
    Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: {getDirectory: async () => root},
    })
    return {
        files,
        restore() {
            Object.defineProperty(navigator, 'storage', {
                configurable: true,
                value: originalStorage,
            })
        },
    }
}

/**
 * @param {string} path
 * @param {number} packedOffset
 * @param {Uint8Array} payload
 * @param {0|8} [compressionMethod]
 * @param {number} [uncompressedLength]
 * @returns {import('../ext/js/dictionary/dictionary-generation-media-store.js').SourceMediaRange}
 */
function makeRecord(path, packedOffset, payload, compressionMethod = 0, uncompressedLength = payload.byteLength) {
    return {
        path,
        packedOffset,
        packedLength: payload.byteLength,
        compressionMethod,
        uncompressedLength,
        signature: computeGenerationMediaCrc(payload),
    }
}

afterEach(() => {
    vi.restoreAllMocks()
})

describe('Generation media v3 sorted-path index', () => {
    test.each(['clear', 'write', 'stage', 'ranges'])('binds the path index to its own file snapshot after %s', async (mode) => {
        const opfs = installMockOpfs()
        try {
            const store = new DictionaryGenerationMediaStore()
            const payload = Uint8Array.of(1, 2, 3)
            const blob = new Blob([payload])
            const oldPlan = createGenerationMediaPathIndex([makeRecord('old.png', 0, payload)], blob.size)
            const newPlan = createGenerationMediaPathIndex([makeRecord('new.png', 0, payload)], blob.size)
            if (oldPlan === null || newPlan === null) { throw new Error('Invalid media fixture') }
            expect(oldPlan.descriptor).toEqual(newPlan.descriptor)
            await store.write(GENERATION, blob, oldPlan)
            await store.inspect(GENERATION, oldPlan.descriptor)
            const oldRead = store.read(GENERATION, oldPlan.descriptor, 'old.png')
            if (mode === 'clear') {
                // The old read has acquired the File promise but has not yet requested its index.
                store.clearReadSnapshots()
                await new DictionaryGenerationMediaStore().write(GENERATION, blob, newPlan)
            }
            await expect(oldRead).resolves.toMatchObject({method: 0})
            switch (mode) {
                case 'write':
                    await store.write(GENERATION, blob, newPlan)
                    break
                case 'stage': {
                    const staged = store.stage(GENERATION, blob, newPlan)
                    staged.select(newPlan)
                    await staged.promise
                    break
                }
                case 'ranges': {
                    const staged = store.stageRanges(GENERATION, newPlan.descriptor)
                    await staged.appendRange(0, blob)
                    staged.select(newPlan)
                    await staged.promise
                    break
                }
            }
            await expect(store.read(GENERATION, newPlan.descriptor, 'old.png')).resolves.toBeNull()
            await expect(store.read(GENERATION, newPlan.descriptor, 'new.png')).resolves.toMatchObject({method: 0})
        } finally {
            opfs.restore()
        }
    })

    test('a late read failure cannot evict the replacement snapshot or its shared index', async () => {
        const opfs = installMockOpfs()
        try {
            const store = new DictionaryGenerationMediaStore()
            const payload = Uint8Array.of(1, 2, 3)
            const blob = new Blob([payload])
            const plan = createGenerationMediaPathIndex([makeRecord('img.png', 0, payload)], blob.size)
            if (!plan) { throw new Error('Invalid media fixture') }
            await store.write(GENERATION, blob, plan)
            await store.inspect(GENERATION, plan.descriptor)
            const entered = deferPromise()
            const release = deferPromise()
            const failure = new Error('Old snapshot unavailable')
            const read = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementationOnce(async () => {
                entered.resolve(void 0)
                await release.promise
                throw failure
            })
            const oldRead = store.read(GENERATION, plan.descriptor, 'img.png')
            await entered.promise
            try {
                store.clearReadSnapshots()
                await store.inspect(GENERATION, plan.descriptor)
                read.mockClear()
                await Promise.all([store.read(GENERATION, plan.descriptor, 'one.png'), store.read(GENERATION, plan.descriptor, 'two.png')])
                expect(read).toHaveBeenCalledOnce()
            } finally {
                release.resolve(void 0)
                await expect(oldRead).rejects.toBe(failure)
            }
            await expect(store.read(GENERATION, plan.descriptor, 'img.png')).resolves.toMatchObject({method: 0})
            expect(read).toHaveBeenCalledTimes(2)
        } finally {
            opfs.restore()
        }
    })

    test('writer matches direct builder byte-for-byte for unsorted mixed-folder/mixed-extension paths and >256 MiB spans', () => {
        const p1 = new TextEncoder().encode('webp-payload-1')
        const p2 = new TextEncoder().encode('gif-payload-2222')
        const p3 = new TextEncoder().encode('png-payload-333333')
        const records = [
            makeRecord('images/ref/105196.webp', 300 * 1024 * 1024, p1, 0),
            makeRecord('images/gaiji/00814.gif', 128, p2, 8, 64),
            makeRecord('assets/icons/badge.png', 512 * 1024 * 1024, p3, 0),
        ]
        const dataBytes = 600 * 1024 * 1024
        const baseline = createGenerationMediaPathIndex(records, dataBytes)
        expect(baseline).not.toBeNull()
        if (baseline === null) { return }
        expect(baseline.descriptor.version).toBe(3)
        expect(baseline.descriptor.slotCount).toBe(3)
        expect(baseline.descriptor.count).toBe(3)
        expect(baseline.descriptor.dataBytes).toBe(dataBytes)
        expect(isGenerationMediaDescriptor(baseline.descriptor)).toBe(true)
        expect(encodeGenerationMediaDescriptor(baseline.descriptor)).toBe(
            JSON.stringify([3, 3, 3, baseline.descriptor.indexBytes, dataBytes]),
        )

        const writer = createGenerationMediaPathIndexWriter(records.length, (i) => records[i].path)
        expect(writer).not.toBeNull()
        if (writer === null) { return }
        expect(writer.geometry()).toEqual({
            version: 3,
            slotCount: 3,
            count: 3,
            indexBytes: baseline.descriptor.indexBytes,
        })
        for (let i = records.length - 1; i >= 0; --i) {
            const r = records[i]
            expect(writer.write(i, r.path, r.packedOffset, r.packedLength, r.uncompressedLength, r.compressionMethod, r.signature)).toBe(true)
        }
        expect(writer.finish(dataBytes)).toEqual(baseline)
    })

    test.each([
        [],
        ['images/a.webp', 'images/a.webp'],
        ['mdict-media/a.webp'],
        ['images/a.json'],
        ['images/\na.webp'],
        ['images/日本語.webp'],
        [`${'a'.repeat(510)}.webp`],
    ].map((paths) => ({paths})))('rejects invalid v3 path sets: $paths', ({paths}) => {
        const records = paths.map((path, i) => ({
            path,
            packedOffset: i * 4,
            packedLength: 4,
            compressionMethod: 0,
            uncompressedLength: 4,
            signature: 0,
        }))
        expect(createGenerationMediaPathIndex(records, 64)).toBeNull()
        expect(createGenerationMediaPathIndexWriter(records.length, (i) => records[i].path)).toBeNull()
    })

    test('rejects v3 dataBytes above 1 GiB and writer mismatches', () => {
        const p1 = new Uint8Array([1, 2, 3, 4])
        const rec = makeRecord('images/ref/1.webp', 0, p1)
        expect(createGenerationMediaPathIndex([rec], 1024 * 1024 * 1024 + 1)).toBeNull()
        expect(isGenerationMediaDescriptor({
            version: 3,
            slotCount: 1,
            count: 1,
            indexBytes: 28 + rec.path.length,
            dataBytes: 1024 * 1024 * 1024 + 1,
        })).toBe(false)

        const writer = createGenerationMediaPathIndexWriter(1, () => rec.path)
        expect(writer).not.toBeNull()
        if (writer === null) { return }
        expect(writer.write(0, 'images/ref/2.webp', 0, 4, 4, 0, rec.signature)).toBe(false)
        expect(writer.finish(4)).toBeNull()
    })

    test('restricts v3 index cleanly and reads kept vs tombstoned vs missing paths from OPFS', async () => {
        const mockOpfs = installMockOpfs()
        try {
            const pA = new TextEncoder().encode('alpha-webp-bytes')
            const pB = new TextEncoder().encode('beta-gif-bytes-1234')
            const pC = new TextEncoder().encode('gamma-png-bytes-567890')
            const span = new Uint8Array(pA.byteLength + pB.byteLength + pC.byteLength)
            span.set(pA, 0)
            span.set(pB, pA.byteLength)
            span.set(pC, pA.byteLength + pB.byteLength)
            const records = [
                makeRecord('images/ref/a.webp', 0, pA),
                makeRecord('images/gaiji/b.gif', pA.byteLength, pB),
                makeRecord('images/ref/c.png', pA.byteLength + pB.byteLength, pC),
            ]
            const fullPlan = createGenerationMediaPathIndex(records, span.byteLength)
            expect(fullPlan).not.toBeNull()
            if (fullPlan === null) { return }

            // Full retention reuses index zero-copy.
            const keptAll = restrictGenerationMediaIndex(fullPlan, ['images/ref/a.webp', 'images/gaiji/b.gif', 'images/ref/c.png'])
            expect(keptAll).not.toBeNull()
            expect(keptAll?.index).toBe(fullPlan.index)

            // Duplicate rejection vs allowDuplicates.
            expect(restrictGenerationMediaIndex(fullPlan, ['images/ref/a.webp', 'images/ref/a.webp'], false)).toBeNull()
            const restricted = restrictGenerationMediaIndex(fullPlan, ['images/ref/c.png', 'images/ref/a.webp', 'images/ref/a.webp'], true)
            expect(restricted).not.toBeNull()
            if (restricted === null || restricted.descriptor.version !== 3) { return }
            expect(restricted.descriptor.count).toBe(2)
            expect(restricted.descriptor.slotCount).toBe(3)
            expect(restricted.descriptor.indexBytes).toBe(fullPlan.descriptor.indexBytes)

            // Stage disjoint out-of-order Uint8Array ranges through stageRanges.
            const store = new DictionaryGenerationMediaStore()
            const geometry = {
                version: /** @type {const} */ (3),
                slotCount: fullPlan.descriptor.slotCount,
                count: fullPlan.descriptor.count,
                indexBytes: fullPlan.descriptor.indexBytes,
            }
            const staged = store.stageRanges(GENERATION, geometry)
            const split = pA.byteLength
            await Promise.all([
                staged.appendRange(split, span.slice(split), span.byteLength),
                staged.appendRange(0, span.slice(0, split), span.byteLength),
            ])
            staged.select(restricted)
            await staged.promise

            const readA = await store.read(GENERATION, restricted.descriptor, 'images/ref/a.webp')
            expect(readA).not.toBeNull()
            expect(new Uint8Array(/** @type {ArrayBuffer} */ (readA?.content))).toEqual(pA)

            const readC = await store.read(GENERATION, restricted.descriptor, 'images/ref/c.png')
            expect(readC).not.toBeNull()
            expect(new Uint8Array(/** @type {ArrayBuffer} */ (readC?.content))).toEqual(pC)

            // Tombstoned and absent paths return null cleanly.
            await expect(store.read(GENERATION, restricted.descriptor, 'images/gaiji/b.gif')).resolves.toBeNull()
            await expect(store.read(GENERATION, restricted.descriptor, 'images/ref/missing.webp')).resolves.toBeNull()
            await expect(store.read(GENERATION, restricted.descriptor, 'images/非ASCII.webp')).resolves.toBeNull()

            // Corruption test 1: flip a byte inside a v3 row's metadata.
            const storedFile = mockOpfs.files.get(`${GENERATION}.bin`)
            expect(storedFile).toBeDefined()
            if (typeof storedFile === 'undefined') { return }
            const corruptedMeta = Uint8Array.from(storedFile)
            corruptedMeta[HEADER_BYTES + 12] ^= 0x01 // flip signature byte of slot 0 (images/gaiji/b.gif)
            mockOpfs.files.set(`${GENERATION}.bin`, corruptedMeta)
            store.clearReadSnapshots()
            await expect(store.read(GENERATION, restricted.descriptor, 'images/gaiji/b.gif')).rejects.toThrow('identity mismatch')

            // Corruption test 2: flip a byte inside the v3 path table (slot 1: images/ref/a.webp).
            // Binary search CRC-authenticates every probed slot so path-table tampering is caught.
            const corruptedPath = Uint8Array.from(storedFile)
            const pathTableStart = HEADER_BYTES + restricted.descriptor.slotCount * 28
            corruptedPath[pathTableStart + 'images/gaiji/b.gif'.length] ^= 0x01
            mockOpfs.files.set(`${GENERATION}.bin`, corruptedPath)
            store.clearReadSnapshots()
            await expect(store.read(GENERATION, restricted.descriptor, 'images/ref/a.webp')).rejects.toThrow('identity mismatch')

            // Corruption test 3: non-zero metadata on tombstoned slot with recomputed CRC.
            const corruptedTombstone = Uint8Array.from(storedFile)
            const view = new DataView(corruptedTombstone.buffer)
            view.setUint32(HEADER_BYTES + 12, 0xdeadbeef, true)
            const rowSlice = corruptedTombstone.subarray(HEADER_BYTES, HEADER_BYTES + restricted.descriptor.indexBytes)
            const pathOff = view.getUint32(HEADER_BYTES + 16, true)
            const pathLen = view.getUint32(HEADER_BYTES + 20, true)
            const pathStart = restricted.descriptor.slotCount * 28 + pathOff
            const combined = new Uint8Array(24 + pathLen)
            combined.set(rowSlice.subarray(0, 24), 0)
            combined.set(rowSlice.subarray(pathStart, pathStart + pathLen), 24)
            view.setUint32(HEADER_BYTES + 24, computeGenerationMediaCrc(combined), true)
            mockOpfs.files.set(`${GENERATION}.bin`, corruptedTombstone)
            store.clearReadSnapshots()
            await expect(store.read(GENERATION, restricted.descriptor, 'images/gaiji/b.gif')).rejects.toThrow('empty slot has payload metadata')
        } finally {
            mockOpfs.restore()
        }
    })

    test('stageRanges waits for in-flight Blob reads before aborting after cancellation', async () => {
        const mockOpfs = installMockOpfs()
        try {
            const pA = new TextEncoder().encode('alpha-payload')
            const pB = new TextEncoder().encode('beta-payload-bytes')
            const records = [
                makeRecord('images/ref/a.webp', 0, pA),
                makeRecord('images/ref/b.webp', pA.byteLength, pB),
            ]
            const plan = createGenerationMediaPathIndex(records, pA.byteLength + pB.byteLength)
            expect(plan).not.toBeNull()
            if (plan === null) { return }
            const store = new DictionaryGenerationMediaStore()
            const geometry = {
                version: /** @type {const} */ (3),
                slotCount: plan.descriptor.slotCount,
                count: plan.descriptor.count,
                indexBytes: plan.descriptor.indexBytes,
            }
            const staged = store.stageRanges(GENERATION, geometry)
            /** @type {() => void} */
            let releaseBlob = () => {}
            const slowBlob = new Blob([pB])
            const origArrayBuffer = slowBlob.arrayBuffer.bind(slowBlob)
            slowBlob.arrayBuffer = () => new Promise((resolve) => {
                releaseBlob = () => { void origArrayBuffer().then(resolve) }
            })
            const firstRange = staged.appendRange(0, pA, pA.byteLength + pB.byteLength)
            const secondRange = staged.appendRange(pA.byteLength, slowBlob, pA.byteLength + pB.byteLength)
            await firstRange
            staged.cancel()
            let promiseSettled = false
            const done = staged.promise.catch(() => { promiseSettled = true })
            await Promise.resolve()
            await Promise.resolve()
            expect(promiseSettled).toBe(false)
            releaseBlob()
            await secondRange
            await done
            expect(promiseSettled).toBe(true)
        } finally {
            mockOpfs.restore()
        }
    })

    test('stageRanges checks cancellation during writable finalization without sealing', async () => {
        const mockOpfs = installMockOpfs()
        try {
            const pA = new TextEncoder().encode('alpha-payload')
            const records = [makeRecord('images/ref/a.webp', 0, pA)]
            const plan = createGenerationMediaPathIndex(records, pA.byteLength)
            expect(plan).not.toBeNull()
            if (plan === null) { return }
            const store = new DictionaryGenerationMediaStore()
            const geometry = {
                version: /** @type {const} */ (3),
                slotCount: plan.descriptor.slotCount,
                count: plan.descriptor.count,
                indexBytes: plan.descriptor.indexBytes,
            }
            const origGetDir = Reflect.get(store, '_getDirectory').bind(store)
            /** @type {() => void} */
            let cancelDuringTruncate = () => {}
            let closed = false
            vi.spyOn(store, '_getDirectory').mockImplementation(async (create) => {
                const dir = await origGetDir(create)
                if (dir === null) { return null }
                const origGetFile = dir.getFileHandle.bind(dir)
                dir.getFileHandle = async (name, opts) => {
                    const handle = await origGetFile(name, opts)
                    const origCreateWritable = handle.createWritable.bind(handle)
                    handle.createWritable = async (wOpts) => {
                        const w = await origCreateWritable(wOpts)
                        const origTrunc = w.truncate.bind(w)
                        w.truncate = async (size) => {
                            await origTrunc(size)
                            cancelDuringTruncate()
                        }
                        const origClose = w.close.bind(w)
                        w.close = async () => {
                            closed = true
                            await origClose()
                        }
                        return w
                    }
                    return handle
                }
                return dir
            })
            const staged = store.stageRanges(GENERATION, geometry)
            cancelDuringTruncate = () => { staged.cancel() }
            await staged.appendRange(0, pA, pA.byteLength)
            staged.select(plan)
            await expect(staged.promise).rejects.toMatchObject({name: 'AbortError'})
            expect(closed).toBe(false)
        } finally {
            mockOpfs.restore()
        }
    })

    test('validateRawZipMediaBatchWasm validates stored/deflated entries and flags retry-window or bad CRC', async () => {
        const {readFile} = await import('node:fs/promises')
        const {deflateRawSync} = await import('node:zlib')
        const {setTermBankWasmModule, validateRawZipMediaBatchWasm} = await import('../ext/js/dictionary/term-bank-wasm-parser.js')
        setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))))
        const enc = new TextEncoder()
        const names = ['images/a.png', 'images/b.webp']
        const bodies = [enc.encode('stored-png-payload-123456'), enc.encode('deflated-webp-payload-'.repeat(8))]
        const offsets = new Float64Array(2)
        const compressedSizes = new Uint32Array(2)
        const uncompressedSizes = new Uint32Array(2)
        const compressionMethods = new Uint8Array(2)
        const signatures = new Uint32Array(2)
        const fnOffsets = new Uint32Array(3)
        const fnParts = names.map((n) => enc.encode(n))
        /** @type {Uint8Array[]} */
        const parts = []
        let cursor = 0
        let fnCursor = 0
        for (let i = 0; i < 2; ++i) {
            const orig = bodies[i]
            const body = i === 1 ? new Uint8Array(deflateRawSync(orig)) : orig
            const method = i === 1 ? 8 : 0
            const hdr = new Uint8Array(30 + fnParts[i].byteLength)
            const dv = new DataView(hdr.buffer)
            dv.setUint32(0, 0x04034b50, true)
            dv.setUint16(8, method, true)
            dv.setUint32(18, body.byteLength, true)
            dv.setUint16(26, fnParts[i].byteLength, true)
            hdr.set(fnParts[i], 30)
            offsets[i] = cursor
            compressedSizes[i] = body.byteLength
            uncompressedSizes[i] = orig.byteLength
            compressionMethods[i] = method
            signatures[i] = computeGenerationMediaCrc(orig)
            fnOffsets[i] = fnCursor
            fnCursor += fnParts[i].byteLength
            parts.push(hdr, body)
            cursor += hdr.byteLength + body.byteLength
        }
        fnOffsets[2] = fnCursor
        const rawFilenamesData = new Uint8Array(fnCursor)
        rawFilenamesData.set(fnParts[0], fnOffsets[0])
        rawFilenamesData.set(fnParts[1], fnOffsets[1])
        const rawBytes = new Uint8Array(cursor)
        let off = 0
        for (const p of parts) {
            rawBytes.set(p, off)
            off += p.byteLength
        }
        const ok = await validateRawZipMediaBatchWasm({
            rawBytes, baseOffset: 0, offsets, compressedSizes, uncompressedSizes, compressionMethods, signatures, rawFilenamesData, rawFilenameOffsets: fnOffsets, start: 0, end: 2,
        })
        expect(ok.status).toBe('ok')
        if (ok.status === 'ok') {
            expect(ok.dataOffsets[0]).toBe(30 + fnParts[0].byteLength)
            expect(ok.dataOffsets[1]).toBe(offsets[1] + 30 + fnParts[1].byteLength)
        }
        const trunc = await validateRawZipMediaBatchWasm({
            rawBytes: rawBytes.subarray(0, rawBytes.byteLength - 4), baseOffset: 0, offsets, compressedSizes, uncompressedSizes, compressionMethods, signatures, rawFilenamesData, rawFilenameOffsets: fnOffsets, start: 0, end: 2,
        })
        expect(trunc.status).toBe('retry-window')
        const badSigs = Uint32Array.from(signatures)
        badSigs[1] ^= 1
        await expect(validateRawZipMediaBatchWasm({
            rawBytes, baseOffset: 0, offsets, compressedSizes, uncompressedSizes, compressionMethods, signatures: badSigs, rawFilenamesData, rawFilenameOffsets: fnOffsets, start: 0, end: 2,
        })).rejects.toThrow()
    })

    test('stageRanges accepts out-of-order Uint8Array ranges over the direct MessagePort fallback and rejects missing ranges', async () => {
        const mockOpfs = installMockOpfs()
        try {
            const pA = new TextEncoder().encode('alpha-direct-')
            const pB = new TextEncoder().encode('beta-direct!')
            const combined = new Uint8Array(pA.byteLength + pB.byteLength)
            combined.set(pA, 0)
            combined.set(pB, pA.byteLength)
            const records = [
                makeRecord('images/ref/a.webp', 0, pA),
                makeRecord('images/ref/b.webp', pA.byteLength, pB),
            ]
            const plan = createGenerationMediaPathIndex(records, combined.byteLength)
            expect(plan).not.toBeNull()
            if (plan === null) { return }
            const store = new DictionaryGenerationMediaStore()
            const geometry = {
                version: /** @type {const} */ (3),
                slotCount: plan.descriptor.slotCount,
                count: plan.descriptor.count,
                indexBytes: plan.descriptor.indexBytes,
            }
            const staged = store.stageRanges(GENERATION, geometry)
            const direct = staged.acquireDirectWritePort()
            expect(direct).not.toBeNull()
            if (direct === null) { return }
            // Send second chunk before first chunk over the direct port.
            const copyB = Uint8Array.from(pB)
            const copyA = Uint8Array.from(pA)
            direct.port.postMessage({type: 'writeAt', offset: direct.payloadOffset + pA.byteLength, chunk: copyB, minSize: direct.payloadOffset + combined.byteLength}, [copyB.buffer])
            staged.recordDirectRange(pA.byteLength, pB.byteLength, combined.byteLength)
            direct.port.postMessage({type: 'writeAt', offset: direct.payloadOffset, chunk: copyA, minSize: direct.payloadOffset + combined.byteLength}, [copyA.buffer])
            staged.recordDirectRange(0, pA.byteLength, combined.byteLength)
            direct.port.postMessage({type: 'direct-write-end', count: 2})
            direct.port.close()
            staged.select(plan)
            await staged.promise
            const readA = await store.read(GENERATION, plan.descriptor, 'images/ref/a.webp')
            const readB = await store.read(GENERATION, plan.descriptor, 'images/ref/b.webp')
            expect(new Uint8Array(readA?.content ?? new ArrayBuffer(0))).toEqual(pA)
            expect(new Uint8Array(readB?.content ?? new ArrayBuffer(0))).toEqual(pB)

            // Shortfall on direct-write-end rejects cleanly without sealing.
            const stagedShort = store.stageRanges(GENERATION, geometry)
            const directShort = stagedShort.acquireDirectWritePort()
            expect(directShort).not.toBeNull()
            if (directShort === null) { return }
            stagedShort.recordDirectRange(0, pA.byteLength, combined.byteLength)
            stagedShort.recordDirectRange(pA.byteLength, pB.byteLength, combined.byteLength)
            directShort.port.postMessage({type: 'direct-write-end', count: 0})
            directShort.port.close()
            stagedShort.select(plan)
            await expect(stagedShort.promise).rejects.toThrow(/ended before all expected|ended before all ranges/)
        } finally {
            mockOpfs.restore()
        }
    })

    test('restrictGenerationMediaIndex reuses index when all occupied slots remain despite holes and accepts generators', () => {
        const pA = new TextEncoder().encode('alpha-payload')
        const pB = new TextEncoder().encode('beta-payload')
        const records = [
            makeRecord('img/cc1.webp', 0, pA),
            makeRecord('img/cc3.webp', pA.byteLength, pB),
        ]
        const plan = createGenerationMediaPathIndex(records, pA.byteLength + pB.byteLength)
        expect(plan).not.toBeNull()
        if (plan === null) { return }
        // Use a generator iterable instead of an Array.
        const gen = function *iterPaths() {
            yield 'img/cc1.webp'
            yield 'img/cc3.webp'
        }
        const restricted = restrictGenerationMediaIndex(plan, gen(), false)
        expect(restricted).not.toBeNull()
        expect(restricted?.descriptor.count).toBe(2)
        expect(restricted?.index).toBe(plan.index)
    })
})
