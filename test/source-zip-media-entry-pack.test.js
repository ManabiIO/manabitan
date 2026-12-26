/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {Buffer} from 'node:buffer'
import {readFile} from 'node:fs/promises'
import {crc32, deflateRawSync} from 'node:zlib'
import {beforeAll, describe, expect, test, vi} from 'vitest'
import {createGenerationMediaIndex} from '../ext/js/dictionary/dictionary-generation-media-store.js'
import {preparePackedSourceZipMedia, preparePackedSourceZipMediaEntries, preparePackedSourceZipMediaIndex, preparePackedSourceZipMediaPathIndex, validatePackedSourceZipMediaSlice} from '../ext/js/dictionary/source-zip-media-pack.js'
import {setTermBankWasmModule, validateAndPackCompressedZipMediaBatchWasm, validateAndPackCompressedZipMediaBatchWebpCompactWasm, validateAndPackRawZipMediaBatchWasm, validateAndPackRawZipMediaBatchWebpCompactWasm} from '../ext/js/dictionary/term-bank-wasm-parser.js'
import {RawZipPayloadReader} from '../ext/js/dictionary/term-bank-source-pipeline.js'

/** @typedef {Parameters<typeof preparePackedSourceZipMediaEntries>[1][number]} ZipEntry */
const FILE_COUNT = 8192
const encoder = new TextEncoder()
const image = Uint8Array.from({length: 512}, (_, i) => i & 7)
const checksum = crc32(image)

beforeAll(async () => {
    setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))))
})

/** Preserve real bounded Blob reads without storing unrelated archive padding. */
class SparseMediaArchive extends Blob {
    /** @type {Array<[number, number]>} */
    ranges = []

    /** @override */
    get size() { return super.size + 128 * 1024 * 1024 }

    /**
     * @override
     * @param {number} [start]
     * @param {number} [end]
     * @param {string} [type]
     */
    slice(start = 0, end = this.size, type = '') {
        this.ranges.push([start, end])
        if (start < 0 || start > super.size || end > super.size + 0xffff) { throw new Error('Unexpected archive range') }
        return new Blob([super.slice(start, Math.min(end, super.size)), new Uint8Array(Math.max(0, end - super.size))], {type})
    }
}

/**
 * @param {{duplicate?: boolean, badHeader?: number}} [options]
 * @returns {{archive: SparseMediaArchive, files: ZipEntry[]}}
 */
function fixture({duplicate = false, badHeader = -1} = {}) {
    const stored = new Uint8Array(image.length + 5)
    const storedView = new DataView(stored.buffer)
    stored[0] = 1
    storedView.setUint16(1, image.length, true)
    storedView.setUint16(3, image.length ^ 0xffff, true)
    stored.set(image, 5)
    const deflated = new Uint8Array(deflateRawSync(image))
    /** @type {BlobPart[]} */
    const parts = []
    /** @type {ZipEntry[]} */
    const files = []
    let offset = 0
    for (let i = 0; i < FILE_COUNT; ++i) {
        const filename = `img/cc${duplicate && i === FILE_COUNT - 1 ? 1 : i + 1}.webp`
        const rawFilename = encoder.encode(filename)
        const payload = i === 0 ? deflated : stored
        const header = new Uint8Array(30 + rawFilename.length)
        const view = new DataView(header.buffer)
        view.setUint32(0, i === badHeader ? 0 : 0x04034b50, true)
        view.setUint16(8, 8, true)
        view.setUint16(26, rawFilename.length, true)
        header.set(rawFilename, 30)
        files.push(/** @type {ZipEntry} */ (/** @type {unknown} */ ({
            filename,
            rawFilename,
            offset,
            compressionMethod: 8,
            signature: checksum,
            compressedSize: payload.length,
            uncompressedSize: image.length,
            encrypted: false,
        })))
        parts.push(header, payload)
        offset += header.length + payload.length
    }
    return {archive: new SparseMediaArchive(parts), files}
}

/**
 * @param {'entries'|'requirements'} mode
 * @param {SparseMediaArchive} archive
 * @param {ZipEntry[]} files
 * @param {() => void} [checkCancellation]
 * @returns {ReturnType<typeof preparePackedSourceZipMedia>}
 */
function prepare(mode, archive, files, checkCancellation = () => {}) {
    const reader = new RawZipPayloadReader(archive)
    if (mode === 'entries') { return preparePackedSourceZipMediaEntries(archive, files, reader, checkCancellation) }
    const requirements = files.map(({filename}, i) => ({
        type: ['image', 'structured-content-image', 'image-reference'][i % 3], source: {path: filename},
    }))
    return preparePackedSourceZipMedia(archive, requirements, new Map(files.map((file) => [file.filename, file])), reader, checkCancellation)
}

describe('direct source ZIP media entries', () => {
    test.each(['physical', 'reverse', 'rotated'])('uses fewer bounded reads and writes the same sealed index for %s input', async (order) => {
        const {archive, files} = fixture()
        if (order === 'reverse') { files.reverse() }
        if (order === 'rotated') { files.push(...files.splice(0, 100)) }
        const packed = await prepare('entries', archive, files)
        if (packed === null) { throw new Error('Expected packed source media') }
        expect(packed.rangeReadCount).toBeLessThan(1 + Math.ceil(files.length / 1024))
        const ranges = [...archive.ranges]
        archive.ranges.length = 0
        for (const file of files) { Object.freeze(file) }
        Object.freeze(files)
        const indexed = await preparePackedSourceZipMediaIndex(archive, files, new RawZipPayloadReader(archive), () => {})
        if (indexed === null || indexed.blob === null) { throw new Error('Expected directly indexed source media') }
        expect(indexed).not.toHaveProperty('records')
        expect(indexed.plan).toEqual(createGenerationMediaIndex(packed.records, packed.blob.size))
        expect(archive.ranges).toEqual(ranges)
        expect(Buffer.from(await indexed.blob.arrayBuffer()).equals(Buffer.from(await packed.blob.arrayBuffer()))).toBe(true)
        expect(indexed.rangeReadBytes).toBe(packed.rangeReadBytes)
        expect(indexed.rangeReadCount).toBe(packed.rangeReadCount)
        expect(indexed.compressedBytes).toBe(packed.compressedBytes)
        expect(indexed.uncompressedBytes).toBe(packed.uncompressedBytes)
    })

    test('streams the exact final archive span including local headers and inter-batch gaps', async () => {
        const {archive, files} = fixture()
        /** @type {Array<{offset: number, blob: Blob}>} */
        const streamed = []
        const reader = new RawZipPayloadReader(archive)
        const readBatch = reader.readBatch.bind(reader)
        /** @type {string[]} */
        const events = []
        vi.spyOn(reader, 'readBatch').mockImplementation(async (...args) => {
            events.push('read')
            return await readBatch(...args)
        })
        const indexed = await preparePackedSourceZipMediaIndex(
            archive,
            files,
            reader,
            () => {},
            (_geometry, offset, blob) => {
                events.push('stage')
                if (!(blob instanceof Blob)) { throw new TypeError('Expected Blob payload range') }
                streamed.push({offset, blob})
            },
        )
        if (indexed === null || indexed.blob === null) { throw new Error('Expected directly indexed source media') }
        expect(streamed).toHaveLength(1)
        expect(events[0]).toBe('stage')
        expect(events[1]).toBe('read')
        expect(streamed[0].offset).toBe(0)
        expect(streamed[0].blob).toBe(indexed.blob)
        let expectedOffset = 0
        for (const {offset, blob} of streamed) {
            expect(offset).toBe(expectedOffset)
            expectedOffset += blob.size
        }
        expect(expectedOffset).toBe(indexed.blob.size)
        expect(Buffer.from(await new Blob(streamed.map(({blob}) => blob)).arrayBuffer()).equals(Buffer.from(await indexed.blob.arrayBuffer()))).toBe(true)
    })

    test('falls back to bounded batch staging when the tail local header is malformed', async () => {
        const {archive, files} = fixture({badHeader: FILE_COUNT - 1})
        const reader = new RawZipPayloadReader(archive)
        const readBatch = reader.readBatch.bind(reader)
        /** @type {string[]} */
        const events = []
        vi.spyOn(reader, 'readBatch').mockImplementation(async (...args) => {
            events.push('read')
            return await readBatch(...args)
        })
        const onRangeReady = vi.fn(() => events.push('range'))
        await expect(preparePackedSourceZipMediaIndex(archive, files, reader, () => {}, onRangeReady)).rejects.toMatchObject({
            name: 'DictionarySourceIntegrityError', message: expect.stringContaining('local header'),
        })
        expect(events[0]).toBe('read')
        expect(onRangeReady.mock.calls.length).toBeGreaterThan(1)
    })

    test('does not stage the early span if cancellation arrives after the tail header read', async () => {
        const {archive, files} = fixture()
        const cancellation = new Error('Cancelled after tail header')
        let checkCount = 0
        const onRangeReady = vi.fn()
        await expect(preparePackedSourceZipMediaIndex(archive, files, new RawZipPayloadReader(archive), () => {
            if (++checkCount === 2) { throw cancellation }
        }, onRangeReady)).rejects.toBe(cancellation)
        expect(onRangeReady).not.toHaveBeenCalled()
        expect(archive.ranges).toHaveLength(1)
    })

    test('does not stage an archive range outside the admitted span', async () => {
        const {archive, files} = fixture()
        const reader = new RawZipPayloadReader(archive)
        const readBatch = reader.readBatch.bind(reader)
        vi.spyOn(reader, 'readBatch').mockImplementation(async (...args) => {
            const batch = await readBatch(...args)
            if (batch !== null) {
                const source = batch.sources.at(-1)
                if (source === void 0) { throw new Error('Expected a source ZIP batch') }
                const compressedTotal = files.reduce((total, file) => total + file.compressedSize, 0)
                source.archiveOffset = Math.floor(Math.min(256 * 1024 * 1024, compressedTotal * 1.125)) + 1
            }
            return batch
        })
        const onRangeReady = vi.fn()
        expect(await preparePackedSourceZipMediaIndex(archive, files, reader, () => {}, onRangeReady)).toBeNull()
        expect(onRangeReady).toHaveBeenCalledOnce()
        expect(onRangeReady.mock.calls[0][1]).toBe(0)
        expect(onRangeReady.mock.calls[0][2].size).toBeLessThanOrEqual(Math.min(256 * 1024 * 1024, files.reduce((total, file) => total + file.compressedSize, 0) * 1.125))
    })

    test.each(['duplicate-name', 'duplicate-offset', 'wrong-namespace', 'sparse-namespace'])('declines a %s direct index before payload reads', async (mode) => {
        const {archive, files} = fixture({duplicate: mode === 'duplicate-name'})
        if (mode === 'duplicate-offset') { files[1].offset = files[0].offset }
        if (mode === 'wrong-namespace' || mode === 'sparse-namespace') {
            const file = files[files.length - 1]
            file.filename = mode === 'wrong-namespace' ? 'different/cc8192.webp' : 'img/cc100000.webp'
            file.rawFilename = encoder.encode(file.filename)
        }
        expect(await preparePackedSourceZipMediaIndex(archive, files, new RawZipPayloadReader(archive), () => {})).toBeNull()
        expect(archive.ranges).toEqual([])
    })

    test('preserves an earlier CRC failure before a later invalid header on the direct path', async () => {
        const {archive, files} = fixture({badHeader: FILE_COUNT - 1})
        files[0].signature = (checksum ^ 1) >>> 0
        await expect(preparePackedSourceZipMediaIndex(archive, files, new RawZipPayloadReader(archive), () => {})).rejects.toMatchObject({
            name: 'DictionarySourceIntegrityError', message: expect.stringContaining('CRC32'),
        })
        expect(archive.ranges).toHaveLength(1)
    })

    test('joins a cancelled direct-index read without starting another batch', async () => {
        const {archive, files} = fixture()
        const error = new DOMException('Cancelled direct source media', 'AbortError')
        await expect(preparePackedSourceZipMediaIndex(archive, files, new RawZipPayloadReader(archive), () => {
            if (archive.ranges.length > 0) { throw error }
        })).rejects.toBe(error)
        expect(archive.ranges).toHaveLength(1)
    })

    test('does not associate a replaced batch path with a reserved numeric index slot', async () => {
        const {archive, files} = fixture()
        const reader = new RawZipPayloadReader(archive)
        const readBatch = reader.readBatch.bind(reader)
        vi.spyOn(reader, 'readBatch').mockImplementation(async (...args) => {
            const result = await readBatch(...args)
            if (result !== null) { result.sources[0].filename = 'img/cc2.webp' }
            return result
        })
        expect(await preparePackedSourceZipMediaIndex(archive, files, reader, () => {})).toBeNull()
        expect(archive.ranges).toHaveLength(1)
    })

    test('preserves every record, byte and index slot in nonphysical request order', async () => {
        const {archive, files} = fixture()
        const selected = files.reverse()
        const baseline = await prepare('requirements', archive, selected)
        const ranges = [...archive.ranges]
        archive.ranges.length = 0
        const candidate = await prepare('entries', archive, selected)
        if (baseline === null || candidate === null) { throw new Error('Expected packed source media') }
        expect(candidate.records).toEqual(baseline.records)
        expect(candidate.records).toHaveLength(FILE_COUNT)
        expect(candidate.records[0].path).toBe('img/cc8192.webp')
        expect(candidate.records.at(-1)?.compressionMethod).toBe(8)
        expect(archive.ranges).toEqual(ranges)
        expect(Buffer.from(await candidate.blob.arrayBuffer()).equals(Buffer.from(await baseline.blob.arrayBuffer()))).toBe(true)
        const candidateIndex = createGenerationMediaIndex(candidate.records, candidate.blob.size)
        const baselineIndex = createGenerationMediaIndex(baseline.records, baseline.blob.size)
        if (candidateIndex === null || baselineIndex === null) { throw new Error('Expected packed media indexes') }
        expect(candidateIndex.descriptor).toEqual(baselineIndex.descriptor)
        expect(Buffer.from(candidateIndex.index).equals(Buffer.from(baselineIndex.index))).toBe(true)
        expect(candidate.compressedBytes).toBe(baseline.compressedBytes)
        expect(candidate.uncompressedBytes).toBe(image.length * FILE_COUNT)
        expect(candidate.rangeReadCount).toBe(baseline.rangeReadCount)
        expect(candidate.rangeReadBytes).toBe(baseline.rangeReadBytes)
    })

    test.each(['entries', 'requirements'])('declines duplicate names before payload I/O (%s)', async (mode) => {
        const {archive, files} = fixture({duplicate: true})
        expect(await prepare(/** @type {'entries'|'requirements'} */ (mode), archive, files)).toBeNull()
        expect(archive.ranges).toEqual([])
    })

    test.each(['encrypted', 'method', 'offset', 'raw-name', 'inline', 'mdict'])('preserves metadata admission for %s', async (kind) => {
        const {archive, files} = fixture()
        const file = files.at(-1)
        if (typeof file === 'undefined') { throw new Error('Missing test image') }
        if (kind === 'encrypted') { file.encrypted = true }
        if (kind === 'method') { file.compressionMethod = 99 }
        if (kind === 'offset') { file.offset = archive.size }
        if (kind === 'raw-name') { file.rawFilename[0] = 0xff }
        if (kind === 'inline') { Object.assign(file, {bytes: new Uint8Array(0)}) }
        if (kind === 'mdict') {
            file.filename = 'mdict-media/test.webp'
            file.rawFilename = encoder.encode(file.filename)
        }
        for (const mode of /** @type {const} */ (['entries', 'requirements'])) {
            expect(await prepare(mode, archive, files)).toBeNull()
            expect(archive.ranges).toEqual([])
        }
    })

    test('preserves generic request type, missing-path and exact-name admission', async () => {
        const {archive, files} = fixture()
        const map = new Map(files.map((file) => [file.filename, file]))
        const requirements = files.map(({filename}) => ({type: 'image', source: {path: filename}}))
        requirements[0].type = 'audio'
        expect(await preparePackedSourceZipMedia(archive, requirements, map, new RawZipPayloadReader(archive), () => {})).toBeNull()
        requirements[0].type = 'image'
        requirements[0].source.path = 'alias.webp'
        expect(await preparePackedSourceZipMedia(archive, requirements, map, new RawZipPayloadReader(archive), () => {})).toBeNull()
        map.set('alias.webp', files[0])
        expect(await preparePackedSourceZipMedia(archive, requirements, map, new RawZipPayloadReader(archive), () => {})).toBeNull()
        expect(archive.ranges).toEqual([])
    })

    test('preserves the requested path when a central entry exposes later diagnostic aliases', async () => {
        const {archive, files} = fixture()
        const map = new Map(files.map((file) => [file.filename, file]))
        const requirements = files.map(({filename}) => ({type: 'image', source: {path: filename}}))
        const requestedPath = files[0].filename
        let reads = 0
        Object.defineProperty(files[0], 'filename', {get() { return ++reads === 1 ? requestedPath : 'diagnostic-alias.webp' }})
        const result = await preparePackedSourceZipMedia(archive, requirements, map, new RawZipPayloadReader(archive), () => {})
        expect(result?.records[0].path).toBe(requestedPath)
        expect(reads).toBeGreaterThan(1)
    })

    test('rejects an unsupported requested extension before reading its entry name', async () => {
        const {archive, files} = fixture()
        const requirements = files.map(({filename}) => ({type: 'image', source: {path: filename}}))
        const map = new Map(files.map((file) => [file.filename, file]))
        requirements[0].source.path = 'not-an-image.json'
        map.set('not-an-image.json', files[0])
        Object.defineProperty(files[0], 'filename', {get() { throw new Error('Unsupported media must decline before reading the name') }})
        await expect(preparePackedSourceZipMedia(archive, requirements, map, new RawZipPayloadReader(archive), () => {})).resolves.toBeNull()
        expect(archive.ranges).toEqual([])
    })

    test.each(['entries', 'requirements'])('keeps an earlier CRC failure ahead of a later malformed header (%s)', async (mode) => {
        const {archive, files} = fixture({badHeader: FILE_COUNT - 1})
        files[0].signature = (checksum ^ 1) >>> 0
        await expect(prepare(/** @type {'entries'|'requirements'} */ (mode), archive, files.reverse())).rejects.toMatchObject({
            name: 'DictionarySourceIntegrityError', message: expect.stringContaining('CRC32'),
        })
        expect(archive.ranges).toHaveLength(1)
    })

    test.each(['entries', 'requirements'])('joins a cancelled read and starts no later payload batch (%s)', async (mode) => {
        const {archive, files} = fixture()
        const error = new DOMException('Cancelled source media', 'AbortError')
        await expect(prepare(/** @type {'entries'|'requirements'} */ (mode), archive, files, () => {
            if (archive.ranges.length > 0) { throw error }
        })).rejects.toBe(error)
        expect(archive.ranges).toHaveLength(1)
    })

    test.each(['entries', 'requirements'])('preserves entry-count admission before any read (%s)', async (mode) => {
        const {archive, files} = fixture()
        expect(await prepare(/** @type {'entries'|'requirements'} */ (mode), archive, files.slice(1))).toBeNull()
        expect(archive.ranges).toEqual([])
    })

    test('builds a v3 sorted-path media index for mixed subdirectories, mixed extensions, and 28-byte local extra fields', async () => {
        const count = 2048
        const extraLen = 28
        // Use high-entropy 1024-byte image payload so header + 28B extra stays well below 12.5% range overhead.
        const rawImage = Uint8Array.from({length: 1024}, (_, i) => ((i * 73) ^ (i >>> 3) ^ ((i * i) & 0xff)) & 0xff)
        const rawImageCrc = crc32(rawImage)
        const deflated = new Uint8Array(deflateRawSync(rawImage))
        /** @type {BlobPart[]} */
        const parts = []
        /** @type {ZipEntry[]} */
        const files = []
        let offset = 0
        for (let i = 0; i < count; ++i) {
            const filename = i % 3 === 0 ?
                `images/gaiji/g${String(i).padStart(5, '0')}.gif` :
                `images/ref/r${String(i).padStart(5, '0')}.webp`
            const rawFilename = encoder.encode(filename)
            const method = i % 2 === 0 ? 0 : 8
            const payload = method === 0 ? rawImage : deflated
            const header = new Uint8Array(30 + rawFilename.length + extraLen)
            const view = new DataView(header.buffer)
            view.setUint32(0, 0x04034b50, true)
            view.setUint16(8, method, true)
            view.setUint16(26, rawFilename.length, true)
            view.setUint16(28, extraLen, true)
            header.set(rawFilename, 30)
            files.push(/** @type {ZipEntry} */ (/** @type {unknown} */ ({
                filename,
                rawFilename,
                offset,
                compressionMethod: method,
                signature: rawImageCrc,
                compressedSize: payload.length,
                uncompressedSize: rawImage.length,
                encrypted: false,
            })))
            parts.push(header, payload)
            offset += header.length + payload.length
        }
        const archive = new SparseMediaArchive(parts)
        const onRangeReady = vi.fn()
        const indexed = await preparePackedSourceZipMediaPathIndex(archive, files, new RawZipPayloadReader(archive), () => {}, onRangeReady, void 0, true, 4)
        expect(indexed).not.toBeNull()
        if (indexed === null || indexed.blob === null) { return }
        expect(indexed.plan.descriptor.version).toBe(3)
        expect(indexed.plan.descriptor.count).toBe(count)
        expect(indexed.plan.descriptor.slotCount).toBe(count)
        expect(indexed.plan.descriptor.dataBytes).toBe(indexed.blob.size)
        expect(onRangeReady).toHaveBeenCalled()

        // Media v3 on (32 MiB, 128 MiB] archives must also succeed without
        // onRangeReady and when a helper slice returns null mid-stream.
        const indexedNoRange = await preparePackedSourceZipMediaPathIndex(archive, files, new RawZipPayloadReader(archive), () => {})
        expect(indexedNoRange).not.toBeNull()
        expect(indexedNoRange?.plan.descriptor).toEqual(indexed.plan.descriptor)

        const emittedIntervals = /** @type {Array<{start: number, end: number}>} */ ([])
        const indexedFallback = await preparePackedSourceZipMediaPathIndex(
            archive,
            files,
            new RawZipPayloadReader(archive),
            () => {},
            (_geometry, rangeOffset, rangeData) => {
                const len = rangeData instanceof Uint8Array ? rangeData.byteLength : rangeData.size
                emittedIntervals.push({start: rangeOffset, end: rangeOffset + len})
            },
            async () => null,
            true,
            2,
        )
        expect(indexedFallback).not.toBeNull()
        expect(indexedFallback?.plan.descriptor).toEqual(indexed.plan.descriptor)
        emittedIntervals.sort((a, b) => a.start - b.start)
        let cursor = 0
        for (const interval of emittedIntervals) {
            expect(interval.start).toBe(cursor)
            cursor = interval.end
        }
        expect(cursor).toBe(indexed.blob.size)
    })

    test('validateAndPackCompressedZipMediaBatchWasm packs store, promotes bloated deflate, preserves tight deflate, supports staging buffers, and rejects bad CRC32', async () => {
        const storedRaw = Uint8Array.from({length: 64}, (_, i) => (i * 37) & 0xff)
        // High-entropy payload where raw DEFLATE is strictly larger than raw bytes
        const bloatedRaw = Uint8Array.from({length: 128}, (_, i) => ((i * 73) ^ (i >>> 1) ^ 0xa5) & 0xff)
        const bloatedDeflate = new Uint8Array(deflateRawSync(bloatedRaw))
        expect(bloatedDeflate.byteLength).toBeGreaterThan(bloatedRaw.byteLength)
        // Highly repetitive payload where raw DEFLATE is strictly smaller than raw bytes
        const tightRaw = new Uint8Array(256).fill(0x41)
        const tightDeflate = new Uint8Array(deflateRawSync(tightRaw))
        expect(tightDeflate.byteLength).toBeLessThan(tightRaw.byteLength)

        const sources = [
            {
                bytes: storedRaw,
                compressionMethod: /** @type {const} */ (0),
                compressedSize: storedRaw.byteLength,
                uncompressedSize: storedRaw.byteLength,
                signature: crc32(storedRaw) >>> 0,
            },
            {
                bytes: bloatedDeflate,
                compressionMethod: /** @type {const} */ (8),
                compressedSize: bloatedDeflate.byteLength,
                uncompressedSize: bloatedRaw.byteLength,
                signature: crc32(bloatedRaw) >>> 0,
            },
            {
                bytes: tightDeflate,
                compressionMethod: /** @type {const} */ (8),
                compressedSize: tightDeflate.byteLength,
                uncompressedSize: tightRaw.byteLength,
                signature: crc32(tightRaw) >>> 0,
            },
        ]

        const expectedLen = storedRaw.byteLength + bloatedRaw.byteLength + tightDeflate.byteLength
        const direct = await validateAndPackCompressedZipMediaBatchWasm(sources)
        expect(direct.compactBytes).toBe(expectedLen)
        expect(direct.bytes.byteLength).toBe(expectedLen)
        expect(direct.bytes.subarray(0, storedRaw.byteLength)).toStrictEqual(storedRaw)
        expect(direct.bytes.subarray(storedRaw.byteLength, storedRaw.byteLength + bloatedRaw.byteLength)).toStrictEqual(bloatedRaw)
        expect(direct.bytes.subarray(storedRaw.byteLength + bloatedRaw.byteLength)).toStrictEqual(tightDeflate)

        const staging = new Uint8Array(new ArrayBuffer(expectedLen + 32))
        staging.fill(0xee)
        const staged = await validateAndPackCompressedZipMediaBatchWasm(sources, staging, 16)
        expect(staged.bytes.buffer).toBe(staging.buffer)
        expect(staged.bytes.byteOffset).toBe(16)
        expect(staged.bytes).toStrictEqual(direct.bytes)

        const badSources = sources.map((s, i) => (i === 1 ? {...s, signature: (s.signature ^ 1) >>> 0} : s))
        await expect(validateAndPackCompressedZipMediaBatchWasm(badSources)).rejects.toThrow(/CRC32/)
    })

    test('packSourceZipMediaSlice produces identical rawFilenamesData for contiguous shared-buffer and separate rawFilename views', async () => {
        const {archive, files} = fixture()
        const totalNameBytes = files.reduce((sum, f) => sum + f.rawFilename.byteLength, 0)
        const sharedArena = new Uint8Array(totalNameBytes)
        let arenaPos = 0
        const contiguousFiles = files.map((file) => {
            const rf = file.rawFilename
            sharedArena.set(rf, arenaPos)
            const view = sharedArena.subarray(arenaPos, arenaPos + rf.byteLength)
            arenaPos += rf.byteLength
            return {...file, rawFilename: view}
        })
        /** @type {Uint8Array[]} */
        const capturedContiguous = []
        /** @type {Uint8Array[]} */
        const capturedSeparate = []
        await preparePackedSourceZipMediaPathIndex(
            archive,
            contiguousFiles,
            new RawZipPayloadReader(archive),
            () => {},
            () => {},
            async (req) => {
                capturedContiguous.push(new Uint8Array(req.rawFilenamesData))
                return null
            },
            false,
            2,
        )
        await preparePackedSourceZipMediaPathIndex(
            archive,
            files,
            new RawZipPayloadReader(archive),
            () => {},
            () => {},
            async (req) => {
                capturedSeparate.push(new Uint8Array(req.rawFilenamesData))
                return null
            },
            false,
            2,
        )
        expect(capturedContiguous.length).toBeGreaterThan(0)
        expect(capturedContiguous).toStrictEqual(capturedSeparate)
    })

    test('streams v4 work-stealing units out of order with boost and helper fallback', async () => {
        const count = 32768
        const vp8PayloadLength = 800
        const webpTotal = 20 + vp8PayloadLength
        const webp = new Uint8Array(webpTotal)
        const dv = new DataView(webp.buffer)
        dv.setUint32(0, 0x46464952, true)
        dv.setUint32(4, webpTotal - 8, true)
        dv.setUint32(8, 0x50424557, true)
        dv.setUint32(12, 0x20385056, true)
        dv.setUint32(16, vp8PayloadLength, true)
        for (let i = 0; i < vp8PayloadLength; ++i) { webp[20 + i] = (i * 19 + 3) & 0xff }
        webp[23] = 0x9d
        webp[24] = 0x01
        webp[25] = 0x2a
        const webpCrc = crc32(webp) >>> 0

        /** @type {BlobPart[]} */
        const parts = []
        /** @type {ZipEntry[]} */
        const files = []
        let offset = 0
        for (let i = 0; i < count; ++i) {
            const filename = `img/cc${i + 1}.webp`
            const rawFilename = encoder.encode(filename)
            const header = new Uint8Array(30 + rawFilename.length)
            const view = new DataView(header.buffer)
            view.setUint32(0, 0x04034b50, true)
            view.setUint16(8, 0, true)
            view.setUint16(26, rawFilename.length, true)
            header.set(rawFilename, 30)
            files.push(/** @type {ZipEntry} */ (/** @type {unknown} */ ({
                filename,
                rawFilename,
                offset,
                compressionMethod: 0,
                signature: webpCrc,
                compressedSize: webp.byteLength,
                uncompressedSize: webp.byteLength,
                encrypted: false,
            })))
            parts.push(header, webp)
            offset += header.length + webp.byteLength
        }
        const archive = new SparseMediaArchive(parts)
        /** @type {Array<{offset: number, length: number}>} */
        const emitted = []
        let boostListener = /** @type {(() => void)|null} */ (null)
        let boosted = false
        let helperSessionsCreated = 0
        let helperRuns = 0
        let injectedFallback = false
        let totalDisposed = 0

        const indexed = await preparePackedSourceZipMediaIndex(
            archive,
            files,
            new RawZipPayloadReader(archive),
            () => {},
            (_geometry, rangeOffset, rangeData) => {
                emitted.push({offset: rangeOffset, length: rangeData instanceof Uint8Array ? rangeData.byteLength : rangeData.size})
            },
            async () => null,
            true,
            2,
            {
                maxWorkerCount: 4,
                v4UnitTargetBytes: 4 * 1024 * 1024,
                isBoosted: () => boosted,
                onBoost: (listener) => {
                    boostListener = listener
                    return () => { boostListener = null }
                },
                createWorkerSession: () => {
                    ++helperSessionsCreated
                    return {
                        async runUnit(request, options = {}) {
                            ++helperRuns
                            if (helperRuns === 1 && !boosted) {
                                boosted = true
                                boostListener?.()
                            }
                            if (!injectedFallback) {
                                injectedFallback = true
                                return {result: null}
                            }
                            /** @type {Uint8Array[]} */
                            const payloadChunks = []
                            const onRange = options.collectPayload ?
                                (/** @type {number} */ _o, /** @type {Blob|Uint8Array} */ data) => {
                                    payloadChunks.push(data instanceof Uint8Array ? data : new Uint8Array(0))
                                } :
                                void 0
                            const result = await validatePackedSourceZipMediaSlice(request, () => {}, onRange)
                            return {result, payloadChunks}
                        },
                        dispose() {
                            ++totalDisposed
                        },
                    }
                },
            },
        )
        expect(indexed).not.toBeNull()
        if (indexed === null) { return }
        expect(indexed.blob).toBeNull()
        expect(indexed.plan.descriptor.version).toBe(5)
        expect(indexed.plan.descriptor.count).toBe(count)
        expect(indexed.plan.descriptor.dataBytes).toBeLessThan(count * (webpTotal - 23))
        expect(helperSessionsCreated).toBeGreaterThanOrEqual(2)
        expect(totalDisposed).toBe(helperSessionsCreated)

        let expectedCursor = 0
        for (const chunk of emitted) {
            expect(chunk.offset).toBe(expectedCursor)
            expectedCursor += chunk.length
        }
        expect(expectedCursor).toBe(indexed.plan.descriptor.dataBytes)
    }, 30000)

    test('validateAndPackRawZipMediaBatchWebpCompactWasm and validateAndPackRawZipMediaBatchWasm match compressed encoders bit-for-bit and reject invalid headers', async () => {
        const vp8PayloadLength = 256
        const webpTotal = 20 + vp8PayloadLength
        const webp = new Uint8Array(webpTotal)
        const wdv = new DataView(webp.buffer)
        wdv.setUint32(0, 0x46464952, true)
        wdv.setUint32(4, webpTotal - 8, true)
        wdv.setUint32(8, 0x50424557, true)
        wdv.setUint32(12, 0x20385056, true)
        wdv.setUint32(16, vp8PayloadLength, true)
        for (let i = 0; i < vp8PayloadLength; ++i) { webp[20 + i] = (i * 31 + 7) & 0xff }
        webp[23] = 0x9d
        webp[24] = 0x01
        webp[25] = 0x2a
        const webpCrc = crc32(webp) >>> 0
        const rawEntries = [
            {name: 'img/c1.webp', data: webp, method: /** @type {0|8} */ (0), extra: new Uint8Array([0xaa, 0xbb]), crc: webpCrc},
            {name: 'img/c2.png', data: image, method: /** @type {0|8} */ (8), extra: new Uint8Array(0), crc: checksum >>> 0},
        ]
        /** @type {Uint8Array[]} */
        const entryChunks = []
        /** @type {Uint8Array[]} */
        const fnChunks = []
        const offsets = new Float64Array(rawEntries.length)
        const compressedSizes = new Uint32Array(rawEntries.length)
        const uncompressedSizes = new Uint32Array(rawEntries.length)
        const compressionMethods = new Uint8Array(rawEntries.length)
        const signatures = new Uint32Array(rawEntries.length)
        const rawFilenameOffsets = new Uint32Array(rawEntries.length + 1)
        const expectedDataOffsets = new Uint32Array(rawEntries.length)
        /** @type {Array<{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number}>} */
        const sources = []
        let rawCursor = 0
        let fnCursor = 0
        for (let i = 0; i < rawEntries.length; ++i) {
            const entry = rawEntries[i]
            const payload = entry.method === 8 ? new Uint8Array(deflateRawSync(entry.data)) : entry.data
            const fnBytes = encoder.encode(entry.name)
            const hdr = new Uint8Array(30 + fnBytes.byteLength + entry.extra.byteLength)
            const hdv = new DataView(hdr.buffer)
            hdv.setUint32(0, 0x04034b50, true)
            hdv.setUint16(8, entry.method, true)
            hdv.setUint16(26, fnBytes.byteLength, true)
            hdv.setUint16(28, entry.extra.byteLength, true)
            hdr.set(fnBytes, 30)
            hdr.set(entry.extra, 30 + fnBytes.byteLength)
            offsets[i] = rawCursor
            expectedDataOffsets[i] = rawCursor + hdr.byteLength
            compressedSizes[i] = payload.byteLength
            uncompressedSizes[i] = entry.data.byteLength
            compressionMethods[i] = entry.method
            signatures[i] = entry.crc
            rawFilenameOffsets[i] = fnCursor
            fnChunks.push(fnBytes)
            fnCursor += fnBytes.byteLength
            entryChunks.push(hdr, payload)
            rawCursor += hdr.byteLength + payload.byteLength
            sources.push({
                bytes: payload,
                compressionMethod: entry.method,
                compressedSize: payload.byteLength,
                uncompressedSize: entry.data.byteLength,
                signature: entry.crc,
            })
        }
        rawFilenameOffsets[rawEntries.length] = fnCursor
        const rawBytes = new Uint8Array(rawCursor)
        let p = 0
        for (const chunk of entryChunks) {
            rawBytes.set(chunk, p)
            p += chunk.byteLength
        }
        const rawFilenamesData = new Uint8Array(fnCursor)
        p = 0
        for (const chunk of fnChunks) {
            rawFilenamesData.set(chunk, p)
            p += chunk.byteLength
        }

        const common = {
            rawBytes,
            baseOffset: 0,
            offsets,
            compressedSizes,
            uncompressedSizes,
            compressionMethods,
            signatures,
            rawFilenamesData,
            rawFilenameOffsets,
            start: 0,
            end: rawEntries.length,
        }
        const refCompact = await validateAndPackCompressedZipMediaBatchWasm(sources)
        const gotCompact = await validateAndPackRawZipMediaBatchWasm(common)
        expect(gotCompact.status).toBe('ok')
        if (gotCompact.status === 'ok') {
            expect(gotCompact.bytes).toStrictEqual(refCompact.bytes)
            expect(gotCompact.dataOffsets).toStrictEqual(expectedDataOffsets)
        }

        const webpOnly = {
            ...common,
            start: 0,
            end: 1,
        }
        const refWebp = await validateAndPackCompressedZipMediaBatchWebpCompactWasm([sources[0]])
        const gotWebp = await validateAndPackRawZipMediaBatchWebpCompactWasm(webpOnly)
        expect(gotWebp.status).toBe('ok')
        if (gotWebp.status === 'ok') {
            expect(gotWebp.bytes).toStrictEqual(refWebp.bytes)
            expect(gotWebp.modesAndLengths).toStrictEqual(refWebp.modesAndLengths)
            expect(gotWebp.dataOffsets).toStrictEqual(expectedDataOffsets.subarray(0, 1))
        }

        // Bad local header signature -> integrity-fallback (-11).
        const badSig = Uint8Array.from(rawBytes)
        badSig[0] ^= 1
        expect((await validateAndPackRawZipMediaBatchWasm({...common, rawBytes: badSig})).status).toBe('integrity-fallback')

        // Encrypted flag -> integrity-fallback (-12).
        const badFlag = Uint8Array.from(rawBytes)
        badFlag[6] |= 1
        expect((await validateAndPackRawZipMediaBatchWasm({...common, rawBytes: badFlag})).status).toBe('integrity-fallback')

        // Filename mismatch -> integrity-fallback (-13).
        const badName = Uint8Array.from(rawBytes)
        badName[30] ^= 1
        expect((await validateAndPackRawZipMediaBatchWasm({...common, rawBytes: badName})).status).toBe('integrity-fallback')

        // Truncated raw window -> retry-window (-10).
        expect((await validateAndPackRawZipMediaBatchWasm({...common, rawBytes: rawBytes.subarray(0, rawBytes.byteLength - 4)})).status).toBe('retry-window')

        // Bad CRC32 throws.
        const badSigs = Uint32Array.from(signatures)
        badSigs[0] ^= 1
        await expect(validateAndPackRawZipMediaBatchWasm({...common, signatures: badSigs})).rejects.toThrow(/CRC32/)
    })

    test('validatePackedSourceZipMediaSlice handles coalesced-window extra-field retry and corrupt filename', async () => {
        const count = 4096
        const vp8PayloadLength = 128
        const webpTotal = 20 + vp8PayloadLength
        const webp = new Uint8Array(webpTotal)
        const wdv = new DataView(webp.buffer)
        wdv.setUint32(0, 0x46464952, true)
        wdv.setUint32(4, webpTotal - 8, true)
        wdv.setUint32(8, 0x50424557, true)
        wdv.setUint32(12, 0x20385056, true)
        wdv.setUint32(16, vp8PayloadLength, true)
        for (let i = 0; i < vp8PayloadLength; ++i) { webp[20 + i] = (i * 13 + 5) & 0xff }
        webp[23] = 0x9d
        webp[24] = 0x01
        webp[25] = 0x2a
        const webpCrc = crc32(webp) >>> 0
        /** @type {BlobPart[]} */
        const parts = []
        const offsets = new Float64Array(count)
        const compressedSizes = new Uint32Array(count)
        const uncompressedSizes = new Uint32Array(count)
        const compressionMethods = new Uint8Array(count)
        const signatures = new Uint32Array(count)
        const rawFilenameOffsets = new Uint32Array(count + 1)
        /** @type {Uint8Array[]} */
        const fnChunks = []
        let fnCursor = 0
        let offset = 0
        for (let i = 0; i < count; ++i) {
            const filename = `img/c${i + 1}.webp`
            const rawFilename = encoder.encode(filename)
            const extraLen = i === count - 1 ? 64 : 0
            const header = new Uint8Array(30 + rawFilename.length + extraLen)
            const view = new DataView(header.buffer)
            view.setUint32(0, 0x04034b50, true)
            view.setUint16(8, 0, true)
            view.setUint16(26, rawFilename.length, true)
            view.setUint16(28, extraLen, true)
            header.set(rawFilename, 30)
            offsets[i] = offset
            compressedSizes[i] = webp.byteLength
            uncompressedSizes[i] = webp.byteLength
            compressionMethods[i] = 0
            signatures[i] = webpCrc
            rawFilenameOffsets[i] = fnCursor
            fnChunks.push(rawFilename)
            fnCursor += rawFilename.byteLength
            parts.push(header, webp)
            offset += header.length + webp.byteLength
        }
        rawFilenameOffsets[count] = fnCursor
        const rawFilenamesData = new Uint8Array(fnCursor)
        let fp = 0
        for (const chunk of fnChunks) {
            rawFilenamesData.set(chunk, fp)
            fp += chunk.byteLength
        }
        const archive = new SparseMediaArchive(parts)
        const res = await validatePackedSourceZipMediaSlice({
            archive,
            rangeStart: 0,
            earlySpanEnd: offset,
            maxSpan: offset,
            isArchiveTail: true,
            offsets,
            compressedSizes,
            uncompressedSizes,
            compressionMethods,
            signatures,
            rawFilenamesData,
            rawFilenameOffsets,
            elideWebpHeaders: true,
        }, () => {}, () => {})
        expect(res).not.toBeNull()
        expect(res?.packedLengths.length).toBe(count)
        expect(res?.packedLengths[0]).toBe(webpTotal - 23)

        // Corrupt a local filename byte in the first entry -> DictionarySourceIntegrityError.
        const corruptParts = parts.map((part, idx) => {
            if (idx !== 0 || !(part instanceof Uint8Array)) { return part }
            const copy = Uint8Array.from(part)
            copy[30] ^= 1
            return copy
        })
        const corruptArchive = new SparseMediaArchive(corruptParts)
        await expect(validatePackedSourceZipMediaSlice({
            archive: corruptArchive,
            rangeStart: 0,
            earlySpanEnd: offset,
            maxSpan: offset,
            isArchiveTail: true,
            offsets,
            compressedSizes,
            uncompressedSizes,
            compressionMethods,
            signatures,
            rawFilenamesData,
            rawFilenameOffsets,
            elideWebpHeaders: true,
        }, () => {}, () => {})).rejects.toThrow(/filename|integrity|disagrees/i)
    })
})
