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

import {afterAll, beforeAll, describe, expect, test, vi} from 'vitest';
import {randomBytes} from 'node:crypto';
import {existsSync, openAsBlob} from 'node:fs';
import {mkdir, mkdtemp, open, readFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {crc32, deflateRawSync, inflateRawSync} from 'node:zlib';
import {Uint8ArrayReader, Uint8ArrayWriter, ZipWriter} from '@zip.js/zip.js';
import {preparePackedSourceZipMedia} from '../ext/js/dictionary/source-zip-media-pack.js';
import {inflateCompressedTermBankSourcesWasm, setTermBankWasmModule} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {AbortableZipReadPool, isNativeReadableBlob, RawZipPayloadReader, TermBankSourcePipeline} from '../ext/js/dictionary/term-bank-source-pipeline.js';
import {BlobReader, Uint8ArrayWriter as BundledUint8ArrayWriter, ZipReader} from '../ext/lib/zip.js';
import {moveFixtureToTrash} from './util/move-fixture-to-trash.js';

const limit = 128 * 1024 * 1024;
const encoder = new TextEncoder();
const name = encoder.encode('term_bank_1.json');
const content = encoder.encode('["日本語", "escaped\\ntext"]');
/** @type {string} */
let directory;
/** @type {Blob} */
let padding;

beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'manabitan-zip-ranges-'));
    const filename = path.join(directory, 'sparse');
    const file = await open(filename, 'w');
    try {
        await file.truncate(limit + 1);
    } finally {
        await file.close();
    }
    padding = await openAsBlob(filename);
});
afterAll(async () => {
    const trash = path.join(homedir(), '.Trash');
    await mkdir(trash, {recursive: true});
    const destination = await mkdtemp(path.join(trash, 'manabitan-zip-ranges-'));
    moveFixtureToTrash(directory, path.join(destination, 'fixture'));
});

/** Real Blob I/O with byte-range accounting; no replacement ZIP/parser. */
class TrackedBlob extends Blob {
    /** @type {number[][]} */
    ranges = [];
    /**
     * @override
     * @returns {Promise<ArrayBuffer>}
     */
    async arrayBuffer() { throw new Error('Whole archive must not be materialized'); }
    /**
     * @override
     * @param {number} [start]
     * @param {number} [end]
     * @param {string} [type]
     * @returns {Blob}
     */
    slice(start = 0, end = this.size, type = '') {
        this.ranges.push([start, end]);
        return super.slice(start, end, type);
    }
}

/**
 * @param {BlobPart[]} parts
 * @param {number} [skipReads]
 * @returns {{archive: TrackedBlob, started: Promise<void>, release: () => void}}
 */
function delayedArchive(parts, skipReads = 0) {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => { release = () => resolve(void 0); });
    /** @type {() => void} */
    let entered = () => {};
    const started = new Promise((resolve) => { entered = () => resolve(void 0); });
    class DelayedRange extends Blob {
        /**
         * @override
         * @returns {Promise<ArrayBuffer>}
         */
        async arrayBuffer() {
            const bytes = await super.arrayBuffer();
            /* eslint-disable @stylistic/semi */
            if (skipReads > 0) {
                --skipReads
                return bytes
            }
            /* eslint-enable @stylistic/semi */
            entered();
            await gate;
            return bytes;
        }
    }
    class DelayedArchive extends TrackedBlob {
        /**
         * @override
         * @param {number} [start]
         * @param {number} [end]
         * @param {string} [type]
         * @returns {Blob}
         */
        slice(start, end, type) { return new DelayedRange([super.slice(start, end, type)]); }
    }
    return {archive: new DelayedArchive(parts), started, release};
}

/**
 * @param {number} method
 * @param {number} [extraLength]
 * @returns {{header: Uint8Array, payload: Uint8Array, file: {filename: string, rawFilename: Uint8Array, offset: number, compressionMethod: number, compressedSize: number, uncompressedSize: number, signature: number, getData: () => void}}}
 */
function entry(method, extraLength = 0) {
    const payload = method === 0 ? content : new Uint8Array(deflateRawSync(content));
    const header = new Uint8Array(30 + name.length + extraLength);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(6, 8, true); // central metadata authoritative with data descriptors
    view.setUint16(8, method, true);
    view.setUint16(26, name.length, true);
    view.setUint16(28, extraLength, true);
    header.set(name, 30);
    return {header,
        payload,
        file: {
            filename: 'term_bank_1.json',
            rawFilename: name,
            offset: 0,
            compressionMethod: method,
            compressedSize: payload.length,
            uncompressedSize: content.length,
            signature: 0,
            getData() {},
        }};
}

/** @returns {AbortSignal} */
function signal() { return new AbortController().signal; }

/**
 * @param {number} count
 * @param {number} [extraLength]
 * @returns {ReturnType<typeof entry>[]}
 */
function contiguousEntries(count, extraLength = 0) {
    let offset = 0;
    return Array.from({length: count}, (_, index) => {
        const source = entry(8, extraLength);
        const filename = `term_bank_${index + 1}.json`;
        const rawFilename = encoder.encode(filename);
        const header = new Uint8Array(30 + rawFilename.length + extraLength);
        header.set(source.header.subarray(0, 30));
        new DataView(header.buffer).setUint16(26, rawFilename.length, true);
        header.set(rawFilename, 30);
        source.header = header;
        Object.assign(source.file, {filename, rawFilename, offset, signature: crc32(content)});
        offset += header.byteLength + source.payload.byteLength;
        return source;
    });
}

/* eslint-disable @stylistic/semi */
/**
 * @param {number} extraLength
 * @returns {ReturnType<typeof entry>[]}
 */
function entriesWithTrailingExtra(extraLength) {
    const sources = contiguousEntries(2)
    const last = sources[1]
    const header = new Uint8Array(last.header.length + extraLength)
    header.set(last.header)
    new DataView(header.buffer).setUint16(28, extraLength, true)
    last.header = header
    return sources
}
/* eslint-enable @stylistic/semi */

describe('ordered term ZIP window admission', () => {
    test('admits only contiguous, bounded entries without data descriptors', () => {
        const archive = new Blob([padding.slice(0, 65 * 1024 * 1024)]);
        const files = [];
        let offset = 0;
        for (let i = 1; i <= 8; ++i) {
            const filename = `term_bank_${i}.json`;
            const rawFilename = encoder.encode(filename);
            const compressedSize = 8 * 1024 * 1024 - 64;
            files.push({
                filename,
                rawFilename,
                offset,
                compressionMethod: 8,
                compressedSize,
                uncompressedSize: compressedSize * 2,
                signature: 1,
                encrypted: false,
                bitFlag: {dataDescriptor: false},
                getData() {},
            });
            offset += 30 + rawFilename.byteLength + compressedSize;
        }
        const reader = new RawZipPayloadReader(archive);
        expect(reader.admitOrderedTermZipWindows(files)).toBe(true);

        const descriptorFiles = files.map((file) => ({...file, bitFlag: {dataDescriptor: true}}));
        expect(new RawZipPayloadReader(archive).admitOrderedTermZipWindows(descriptorFiles)).toBe(false);
        const noncontiguousFiles = files.map((file, index) => ({...file, offset: file.offset + (index === 4 ? 1 : 0)}));
        expect(new RawZipPayloadReader(archive).admitOrderedTermZipWindows(noncontiguousFiles)).toBe(false);
    });

    test('declines a real final ZIP data descriptor while zip.js extracts and CRC-checks it', async () => {
        const payload = randomBytes(8 * 1024 * 1024);
        const compressed = new Uint8Array(deflateRawSync(payload, {level: 0}));
        const signature = crc32(payload);
        /**
         * @param {number} descriptorIndex
         * @returns {Promise<{archive: Blob, reader: {close: () => Promise<void>}, files: Parameters<RawZipPayloadReader['admitOrderedTermZipWindows']>[0]}>}
         */
        async function createArchive(descriptorIndex) {
            const writer = new ZipWriter(new Uint8ArrayWriter(), {
                passThrough: true,
                compressionMethod: 8,
                dataDescriptor: false,
                extendedTimestamp: false,
                useUnicodeFileNames: false,
            });
            for (let i = 0; i < 8; ++i) {
                await writer.add(`term_bank_${i + 1}.json`, new Uint8ArrayReader(compressed), {
                    passThrough: true,
                    compressionMethod: 8,
                    uncompressedSize: payload.length,
                    signature,
                    dataDescriptor: i === descriptorIndex,
                });
            }
            const archive = new Blob([await writer.close()]);
            const reader = new ZipReader(new BlobReader(archive));
            return {archive, reader, files: /** @type {Parameters<RawZipPayloadReader['admitOrderedTermZipWindows']>[0]} */ (await reader.getEntries())};
        }

        const contiguous = await createArchive(-1);
        expect(contiguous.files.every((file) => Reflect.get(Reflect.get(file, 'bitFlag'), 'dataDescriptor') === false)).toBe(true);
        expect(new RawZipPayloadReader(contiguous.archive).admitOrderedTermZipWindows(contiguous.files)).toBe(true);
        await contiguous.reader.close();

        const described = await createArchive(7);
        const lastFile = described.files.at(-1);
        if (!lastFile) { throw new Error('Final ZIP member missing'); }
        expect(Reflect.get(lastFile, 'filename')).toBe('term_bank_8.json');
        expect(Reflect.get(Reflect.get(lastFile, 'bitFlag'), 'dataDescriptor')).toBe(true);
        expect(new RawZipPayloadReader(described.archive).admitOrderedTermZipWindows(described.files)).toBe(false);
        const getData = Reflect.get(lastFile, 'getData');
        if (typeof getData !== 'function') { throw new Error('Production ZIP reader did not expose entry extraction'); }
        const extracted = await Reflect.apply(getData, lastFile, [new BundledUint8ArrayWriter(), {checkSignature: true}]);
        expect(Buffer.compare(Buffer.from(extracted), payload)).toBe(0);
        await described.reader.close();
    });
});

describe('coalesced admitted compressed-source reads', () => {
    test('counts actual dispatched ranges and leaves cached whole-archive reads at zero', async () => {
        const sources = contiguousEntries(4);
        const parts = sources.flatMap(({header, payload}) => [header, payload]);
        const cached = new RawZipPayloadReader(new Blob(parts));
        await Promise.all(sources.map(({file}) => cached.read(file, signal(), true)));
        expect(cached.getCoalescedRangeReadCounts()).toEqual({logicalRequests: 0, physicalRanges: 0});
        const {archive, started, release} = delayedArchive([...parts, padding]);
        const reader = new RawZipPayloadReader(archive);
        const reads = Promise.all(sources.map(({file}) => reader.read(file, signal(), true)));
        try {
            expect(reader.getCoalescedRangeReadCounts()).toEqual({logicalRequests: 0, physicalRanges: 0});
            await started;
            expect(reader.getCoalescedRangeReadCounts()).toEqual({logicalRequests: 4, physicalRanges: 1});
        } finally { release(); }
        await reads;
        expect(reader.getCoalescedRangeReadCounts()).toEqual({logicalRequests: 4, physicalRanges: archive.ranges.length});
    });

    test('reduces adjacent reads without reading additional bytes or sharing transferable payloads', async () => {
        const sources = contiguousEntries(4);
        const parts = sources.flatMap(({header, payload}) => [header, payload]);
        const baseline = new TrackedBlob([...parts, padding]);
        const candidate = new TrackedBlob([...parts, padding]);
        const direct = new RawZipPayloadReader(baseline);
        const coalesced = new RawZipPayloadReader(candidate);
        const expected = await Promise.all(sources.map(({file}) => direct.read(file, signal())));
        const actual = await Promise.all(sources.map(({file}) => coalesced.read(file, signal(), true)));
        expect(actual).toEqual(expected);
        expect(baseline.ranges).toHaveLength(4);
        expect(candidate.ranges).toEqual([[0, parts.reduce((sum, part) => sum + part.byteLength, 0)]]);
        expect(candidate.ranges[0][1]).toBe(baseline.ranges.reduce((sum, [start, end]) => sum + end - start, 0));
        expect(new Set(actual.map(({buffer}) => buffer)).size).toBe(4);
        for (const bytes of actual) {
            expect(bytes.byteOffset).toBe(0);
            expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
        }
        structuredClone(actual[0].buffer, {transfer: [actual[0].buffer]});
        expect(actual[0].byteLength).toBe(0);
        expect(actual.slice(1)).toEqual(expected.slice(1));
    });

    test('does not read an unclaimed entry between independently admitted groups', async () => {
        const sources = contiguousEntries(4);
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding]);
        const reader = new RawZipPayloadReader(archive);
        const selected = [sources[3], sources[0], sources[1]];
        const actual = await Promise.all(selected.map(({file}) => reader.read(file, signal(), true)));
        expect(actual).toEqual(selected.map(({payload}) => payload));
        expect(archive.ranges).toEqual([
            [0, sources[2].file.offset],
            [sources[3].file.offset, sources[3].file.offset + sources[3].header.byteLength + sources[3].payload.byteLength],
        ]);
    });

    test('caps merged requests while preserving every admitted byte', async () => {
        const sources = contiguousEntries(3);
        let offset = 0;
        for (const source of sources) {
            source.payload = new Uint8Array(1536 * 1024).fill(0x61);
            new DataView(source.header.buffer).setUint16(8, 0, true);
            Object.assign(source.file, {offset, compressionMethod: 0, compressedSize: source.payload.byteLength, uncompressedSize: source.payload.byteLength});
            offset += source.header.byteLength + source.payload.byteLength;
        }
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding]);
        const reader = new RawZipPayloadReader(archive);
        const actual = await Promise.all(sources.map(({file}) => reader.read(file, signal(), true)));
        expect(actual.map((bytes) => crc32(bytes))).toEqual(sources.map(({payload}) => crc32(payload)));
        expect(archive.ranges).toHaveLength(2);
        expect(archive.ranges.every(([start, end]) => end - start <= 4 * 1024 * 1024)).toBe(true);
        expect(archive.ranges.reduce((sum, [start, end]) => sum + end - start, 0)).toBe(offset);
    });

    test('retains independent ownership for overlapping exact payload reads after an extra field', async () => {
        const [source] = contiguousEntries(1, 32);
        const archive = new TrackedBlob([source.header, source.payload, padding]);
        const reader = new RawZipPayloadReader(archive);
        const actual = await Promise.all([0, 1].map(() => reader.read(source.file, signal(), true)));
        expect(actual).toEqual([source.payload, source.payload]);
        expect(archive.ranges).toHaveLength(2);
        expect(actual[0].buffer).not.toBe(actual[1].buffer);
        structuredClone(actual[0].buffer, {transfer: [actual[0].buffer]});
        expect(actual[1]).toEqual(source.payload);
    });

    test('retains the existing owned exact-read buffer when no peer can share its range', async () => {
        const [source] = contiguousEntries(1, 32);
        const archive = new TrackedBlob([source.header, source.payload, padding]);
        const reader = new RawZipPayloadReader(archive);
        const original = reader._readBlobRange.bind(reader);
        /** @type {Uint8Array[]} */
        const physicalReads = [];
        const read = vi.spyOn(reader, '_readBlobRange').mockImplementation(async (...args) => {
            const bytes = await original(...args);
            physicalReads.push(bytes);
            return bytes;
        });
        try {
            const actual = await reader.read(source.file, signal(), true);
            expect(actual).toEqual(source.payload);
            expect(physicalReads).toHaveLength(2);
            expect(actual).toBe(physicalReads[1]);
        } finally { read.mockRestore(); }
    });

    test.each(['signature', 'encrypted', 'method', 'filename', 'name-length'])('retains the exact local-header failure independently of an adjacent healthy entry: %s', async (kind) => {
        const sources = contiguousEntries(2);
        const damaged = sources[1];
        const view = new DataView(damaged.header.buffer);
        if (kind === 'signature') { view.setUint32(0, 0, true); }
        if (kind === 'encrypted') { view.setUint16(6, 1, true); }
        if (kind === 'method') { view.setUint16(8, 0, true); }
        if (kind === 'filename') { damaged.header[30] ^= 1; }
        if (kind === 'name-length') { view.setUint16(26, 0, true); }
        const parts = [...sources.flatMap(({header, payload}) => [header, payload]), padding];
        const baseline = new RawZipPayloadReader(new TrackedBlob(parts));
        const archive = new TrackedBlob(parts);
        const candidate = new RawZipPayloadReader(archive);
        const expected = await baseline.read(damaged.file, signal()).then(() => null, (error) => error);
        const [healthy, failure] = await Promise.allSettled(sources.map(({file}) => candidate.read(file, signal(), true)));
        expect(healthy).toEqual({status: 'fulfilled', value: sources[0].payload});
        expect(failure).toMatchObject({status: 'rejected', reason: {name: expected.name, message: expected.message}});
        expect(archive.ranges).toHaveLength(1);
    });

    test.skipIf(!existsSync(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)))('retains the native inflater CRC error for coalesced source bytes', async () => {
        setTermBankWasmModule(await WebAssembly.compile(await readFile(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url))));
        const sources = contiguousEntries(4);
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding]);
        const reader = new RawZipPayloadReader(archive);
        const direct = await Promise.all(sources.map(({file}) => reader.read(file, signal())));
        const coalesced = await Promise.all(sources.map(({file}) => reader.read(file, signal(), true)));
        /**
         * @param {Uint8Array[]} payloads
         * @returns {Parameters<typeof inflateCompressedTermBankSourcesWasm>[0]}
         */
        const makeSources = (payloads) => sources.map(({file}, index) => ({
            bytes: payloads[index],
            compressionMethod: /** @type {0|8} */ (file.compressionMethod),
            compressedSize: file.compressedSize,
            uncompressedSize: file.uncompressedSize,
            signature: file.signature,
            filename: file.filename,
        }));
        const inflated = await inflateCompressedTermBankSourcesWasm(makeSources(coalesced));
        expect(inflated.uncompressedBytes).toBe(content.byteLength * sources.length);
        sources[2].file.signature = (sources[2].file.signature ^ 1) >>> 0;
        const expected = await inflateCompressedTermBankSourcesWasm(makeSources(direct)).then(() => null, (error) => error);
        expect(expected).toMatchObject({name: 'DictionarySourceIntegrityError'});
        await expect(inflateCompressedTermBankSourcesWasm(makeSources(coalesced))).rejects.toMatchObject({name: expected.name, message: expected.message});
    });

    test('cancels one owner without dropping its adjacent peer or replacing its cancellation reason', async () => {
        const sources = contiguousEntries(2);
        const {archive, started, release} = delayedArchive([...sources.flatMap(({header, payload}) => [header, payload]), padding]);
        const reader = new RawZipPayloadReader(archive);
        const cancelled = new AbortController();
        const reason = new Error('Cancelled only the first source');
        const first = reader.read(sources[0].file, cancelled.signal, true);
        const second = reader.read(sources[1].file, signal(), true);
        const rejected = expect(first).rejects.toBe(reason);
        await started;
        cancelled.abort(reason);
        release();
        await rejected;
        expect(await second).toEqual(sources[1].payload);
        expect(archive.ranges).toHaveLength(1);
    });

    test('joins shared Blob I/O through pool disposal, including released owners', async () => {
        const sources = contiguousEntries(2);
        const {archive, started, release} = delayedArchive([...sources.flatMap(({header, payload}) => [header, payload]), padding]);
        const reader = new RawZipPayloadReader(archive);
        const pool = new AbortableZipReadPool(async (file, abortSignal) => await reader.read(file, abortSignal, true));
        const reads = sources.map(({file}) => pool.read(file));
        const settled = Promise.allSettled(reads);
        pool.release(sources[0].file);
        await started;
        let disposed = false;
        const disposal = pool.dispose().then(() => { disposed = true; });
        await Promise.resolve();
        expect(disposed).toBe(false);
        release();
        await disposal;
        const results = await settled;
        expect(results).toHaveLength(2);
        for (const result of results) { expect(result).toMatchObject({status: 'rejected', reason: {name: 'AbortError'}}); }
        expect(archive.ranges).toHaveLength(1);
    });

    test('cancels queued owners before physical I/O starts', async () => {
        const sources = contiguousEntries(2);
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding]);
        const reader = new RawZipPayloadReader(archive);
        const pool = new AbortableZipReadPool(async (file, abortSignal) => await reader.read(file, abortSignal, true));
        const reads = Promise.allSettled(sources.map(({file}) => pool.read(file)));
        await pool.dispose();
        for (const result of await reads) { expect(result).toMatchObject({status: 'rejected', reason: {name: 'AbortError'}}); }
        expect(archive.ranges).toEqual([]);
        expect(reader.getCoalescedRangeReadCounts()).toEqual({logicalRequests: 0, physicalRanges: 0});
    });
});

describe('bounded large ZIP entry reads', () => {
    test('batches owned or already cached bytes while retaining large-Blob ranged policy', async () => {
        const source = entry(8);
        let wholeArchiveReads = 0;
        class TrackedSmallBlob extends Blob {
            /** @returns {Promise<ArrayBuffer>} */
            async arrayBuffer() {
                ++wholeArchiveReads;
                return await super.arrayBuffer();
            }
        }
        const smallBlob = new TrackedSmallBlob([source.header, source.payload]);
        const smallReader = new RawZipPayloadReader(smallBlob);
        expect(smallReader.supportsBatchReads()).toBe(false);
        expect(smallReader.supportsCachedBatchReads()).toBe(false);
        expect(wholeArchiveReads).toBe(0);
        await smallReader.read(source.file, signal());
        expect(smallReader.supportsBatchReads()).toBe(true);
        expect(smallReader.supportsCachedBatchReads()).toBe(true);
        expect(wholeArchiveReads).toBe(1);

        const smallBuffer = new ArrayBuffer(64);
        const bufferReader = new RawZipPayloadReader(smallBuffer);
        expect(bufferReader.supportsBatchReads()).toBe(true);
        expect(bufferReader.supportsCachedBatchReads()).toBe(true);

        const largeReader = new RawZipPayloadReader(padding);
        expect(largeReader.supportsBatchReads()).toBe(true);
        expect(largeReader.supportsCachedBatchReads()).toBe(false);
    });

    test('coalesces nearby payloads and validates every local entry header', async () => {
        const first = entry(8, 4);
        const second = entry(0, 2);
        second.file.filename = 'term_bank_2.json';
        second.file.rawFilename = encoder.encode(second.file.filename);
        const secondHeader = Uint8Array.from(second.header);
        secondHeader.set(second.file.rawFilename, 30);
        second.file.offset = first.header.length + first.payload.length;
        const archive = new TrackedBlob([first.header, first.payload, secondHeader, second.payload, padding]);
        const reader = new RawZipPayloadReader(archive);

        const batch = await reader.readBatch([second.file, first.file], signal());

        expect(batch?.rangeReadCount).toBe(1);
        expect(batch?.rangeReadBytes).toBe(archive.ranges[0][1] - archive.ranges[0][0]);
        expect(archive.ranges).toHaveLength(1);
        expect(batch?.sources.map(({filename}) => filename)).toEqual(['term_bank_1.json', 'term_bank_2.json']);
        expect(batch?.sources.map(({bytes}) => bytes)).toEqual([first.payload, second.payload]);
    });

    /* eslint-disable @stylistic/semi */
    test.each([
        {borrowed: false, reversed: false, retry: false},
        {borrowed: false, reversed: true, retry: false},
        {borrowed: true, reversed: false, retry: false},
        {borrowed: true, reversed: true, retry: true},
    ])('preserves batch snapshots across metadata replacement: %j', async ({borrowed, reversed, retry}) => {
        const sources = retry ? entriesWithTrailingExtra(65535) : contiguousEntries(3)
        const expected = sources.map(({file, header, payload}) => ({
            file,
            archiveOffset: file.offset + header.length,
            bytes: payload,
            compressionMethod: file.compressionMethod,
            compressedSize: file.compressedSize,
            uncompressedSize: file.uncompressedSize,
            signature: file.signature,
            filename: file.filename,
        }))
        const files = sources.map(({file}) => file)
        if (reversed) { files.reverse() }
        const {archive, started, release} = delayedArchive([...sources.flatMap(({header, payload}) => [header, payload]), padding], retry ? 1 : 0)
        const pending = new RawZipPayloadReader(archive).readBatch(files, signal(), () => false, borrowed)
        await started
        try {
            for (const file of files) {
                Object.assign(file, {offset: -1, compressedSize: 0, uncompressedSize: 0, compressionMethod: 99, signature: -1, filename: 'changed', rawFilename: new Uint8Array(0)})
            }
            files.length = 0
        } finally {
            release()
        }
        const batch = await pending
        expect(batch?.sources).toEqual(expected)
        expect(batch?.rangeReadCount).toBe(retry ? 2 : 1)
        if (borrowed) {
            expect(batch?.sources[0].bytes.buffer).toBe(batch?.sources[1].bytes.buffer)
        } else {
            expect(batch?.sources[0].bytes.buffer).not.toBe(batch?.sources[1].bytes.buffer)
        }
    })

    test.each([false, true])('preserves stable equal-offset order and distinct sources (borrowed=%s)', async (borrowed) => {
        const sources = contiguousEntries(2)
        const duplicate = {...sources[0].file, signature: 123}
        const files = [sources[1].file, duplicate, sources[0].file]
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding])
        const batch = await new RawZipPayloadReader(archive).readBatch(files, signal(), () => false, borrowed)
        expect(batch?.sources.map(({file}) => file)).toEqual([duplicate, sources[0].file, sources[1].file])
        expect(batch?.sources.map(({bytes}) => bytes)).toEqual([sources[0].payload, sources[0].payload, sources[1].payload])
        expect(batch?.sources.map(({signature}) => signature)).toEqual([123, sources[0].file.signature, sources[1].file.signature])
        expect(batch?.sources[0]).not.toBe(batch?.sources[1])
    })

    test.each([false, true])('keeps synchronous metadata getters aligned with the observed file list (append=%s)', async (append) => {
        const sources = contiguousEntries(2)
        const [first, last] = sources.map(({file}) => file)
        const files = append ? [last] : [last, first]
        const offset = last.offset
        Object.defineProperty(last, 'offset', {get() {
            if (append) {
                files.push(first)
            } else {
                files.length = 1
            }
            return offset
        }})
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding])
        const batch = await new RawZipPayloadReader(archive).readBatch(files, signal(), () => false, true)
        expect(batch?.sources.map(({file}) => file)).toEqual(append ? [first, last] : [last])
        expect(batch?.sources.map(({bytes}) => bytes)).toEqual(append ? sources.map(({payload}) => payload) : [sources[1].payload])
    })

    test('preserves local offsets above uint32 in a virtually positioned Blob', async () => {
        const sources = contiguousEntries(2)
        const offset = 2 ** 32 + 257
        // Node's Blob implementation cannot slice above uint32. Position a
        // real bounded Blob at the large offset without allocating that gap.
        class PositionedBlob extends Blob {
            /** @type {number[][]} */
            ranges = []
            /** @override */
            get size() { return offset + super.size }
            /**
             * @override
             * @param {number} [start]
             * @param {number} [end]
             * @param {string} [type]
             * @returns {Blob}
             */
            slice(start = 0, end = this.size, type = '') {
                this.ranges.push([start, end])
                expect(start).toBeGreaterThanOrEqual(offset)
                return super.slice(start - offset, end - offset, type)
            }
        }
        for (const source of sources) { source.file.offset += offset }
        const archive = new PositionedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding])
        const batch = await new RawZipPayloadReader(archive).readBatch(sources.map(({file}) => file).reverse(), signal(), () => false, true)
        expect(batch?.sources.map(({archiveOffset}) => archiveOffset)).toEqual(sources.map(({file, header}) => file.offset + header.length))
        expect(batch?.sources.map(({bytes}) => bytes)).toEqual(sources.map(({payload}) => payload))
        expect(archive.ranges[0][0]).toBe(offset)
        expect(batch?.rangeReadCount).toBe(1)
    })
    /* eslint-enable @stylistic/semi */

    test('borrows cached Blob bytes only for the synchronous media inflater', async () => {
        const {header, payload, file} = entry(8);
        const archive = new Blob([header, payload]);
        const reader = new RawZipPayloadReader(archive);
        const first = await reader.readBatch([file], signal(), () => false, 'cached-media');
        expect(first?.sources[0].bytes).toEqual(payload);
        expect(first?.sources[0].bytes.buffer.byteLength).toBe(payload.byteLength);

        const borrowed = await reader.readBatch([file], signal(), () => false, 'cached-media');
        expect(borrowed?.sources[0].bytes).toEqual(payload);
        expect(borrowed?.sources[0].bytes.buffer.byteLength).toBe(archive.size);
        const owned = await reader.readBatch([file], signal());
        expect(owned?.sources[0].bytes.buffer.byteLength).toBe(payload.byteLength);

        const mutable = await archive.arrayBuffer();
        const fromMutable = await new RawZipPayloadReader(mutable).readBatch([file], signal(), () => false, 'cached-media');
        new Uint8Array(mutable).fill(0);
        expect(fromMutable?.sources[0].bytes).toEqual(payload);
    });

    test('borrows payload subviews only from bounded large-Blob ranges', async () => {
        const first = entry(8, 4);
        const second = entry(0, 2);
        second.file.filename = 'term_bank_2.json';
        second.file.rawFilename = encoder.encode(second.file.filename);
        const secondHeader = Uint8Array.from(second.header);
        secondHeader.set(second.file.rawFilename, 30);
        second.file.offset = first.header.length + first.payload.length;
        const archive = new TrackedBlob([first.header, first.payload, secondHeader, second.payload, padding]);
        const reader = new RawZipPayloadReader(archive);

        const batch = await reader.readBatch([second.file, first.file], signal(), () => false, true);

        expect(batch?.sources.map(({bytes}) => bytes)).toEqual([first.payload, second.payload]);
        expect(batch?.sources[0].bytes.buffer).toBe(batch?.sources[1].bytes.buffer);
        expect(batch?.sources[0].bytes.byteOffset).toBeGreaterThan(0);
        /* eslint-disable @stylistic/semi */
        expect(batch?.sources[0].bytes.buffer.byteLength).toBe(batch?.rangeReadBytes)
        expect(batch?.rangeReadCount).toBe(1)
        expect(batch?.rangeReadBytes).toBe(archive.ranges.reduce((sum, [start, end]) => sum + end - start, 0))
        expect(archive.ranges).toHaveLength(1)
        /* eslint-enable @stylistic/semi */

        const smallArchive = new TrackedBlob([first.header, first.payload]);
        expect(await new RawZipPayloadReader(smallArchive).readBatch([first.file], signal(), () => false, true)).toBeNull();
        expect(smallArchive.ranges).toEqual([]);
    });

    test('coalesces the full deferred media entry limit in a bounded Blob range', async () => {
        const entries = Array.from({length: 1024}, (_, index) => {
            const result = entry(0);
            result.file.filename = 'image-' + String(index).padStart(5, '0') + '.webp';
            result.file.rawFilename = encoder.encode(result.file.filename);
            result.file.offset = index * (result.header.length + result.payload.length);
            result.header.set(result.file.rawFilename, 30);
            return result;
        });
        const archive = new TrackedBlob([...entries.flatMap(({header, payload}) => [header, payload]), padding]);
        const batch = await new RawZipPayloadReader(archive).readBatch(entries.map(({file}) => file), signal());

        expect(batch?.rangeReadCount).toBe(1);
        expect(batch?.sources.map(({filename}) => filename)).toEqual(entries.map(({file}) => file.filename));
        expect(batch?.sources.map(({bytes}) => bytes)).toEqual(entries.map(({payload}) => payload));
    });

    test.skipIf(!existsSync(new URL('../ext/lib/term-bank-parser.wasm', import.meta.url)))('projects checked stored and compressed payloads into one source span', async () => {
        const nativeFetch = globalThis.fetch;
        vi.stubGlobal('fetch', async (/** @type {RequestInfo|URL} */ resource) => {
            const url = resource instanceof URL ? resource : new URL(String(resource));
            return url.protocol === 'file:' ? new Response(await readFile(url)) : await nativeFetch(resource);
        });
        try {
            const image = Uint8Array.from({length: 512}, (_, index) => index & 7);
            const deflated = new Uint8Array(deflateRawSync(image));
            const stored = new Uint8Array(image.length + 5);
            stored[0] = 1;
            const deflateHeader = new DataView(stored.buffer);
            deflateHeader.setUint16(1, image.length, true);
            deflateHeader.setUint16(3, image.length ^ 0xffff, true);
            stored.set(image, 5);
            const signature = crc32(image);
            const row = {dictionary: 'Media ZIP test', expression: 'term', reading: '', definitionTags: '', rules: '', score: 0, glossary: []};
            /** @type {import('dictionary-importer').ImportRequirement[]} */
            const requests = [];
            /** @type {BlobPart[]} */
            const parts = [];
            /** @type {Map<string, {offset: number, signature: number}>} */
            const entryMap = new Map();
            let offset = 0;
            for (let i = 0; i < 8192; ++i) {
                const filename = `image${i}.webp`;
                const rawFilename = encoder.encode(filename);
                const data = i === 0 ? deflated : stored;
                const header = new Uint8Array(30 + rawFilename.length);
                const view = new DataView(header.buffer);
                view.setUint32(0, 0x04034b50, true);
                view.setUint16(8, 8, true);
                view.setUint16(26, rawFilename.length, true);
                header.set(rawFilename, 30);
                parts.push(header, data);
                const metadata = {
                    filename,
                    rawFilename,
                    compressionMethod: 8,
                    offset,
                    signature,
                    compressedSize: data.length,
                    uncompressedSize: image.length,
                    encrypted: false,
                };
                entryMap.set(filename, metadata);
                requests.push(i % 2 === 0 ?
                    {type: 'image', source: {type: 'image', path: filename}, target: {type: 'image', path: ''}, entry: row} :
                    {type: 'image-reference', source: {path: filename}, entry: row});
                offset += header.length + data.length;
            }
            const archive = new TrackedBlob([...parts, padding]);
            const files = /** @type {import('dictionary-importer').ArchiveFileMap} */ (/** @type {unknown} */ (entryMap));
            const reader = new RawZipPayloadReader(archive);
            const prepared = await preparePackedSourceZipMedia(archive, requests.reverse(), files, reader, () => {});
            expect(prepared?.records).toHaveLength(8192);
            expect(prepared?.blob.size).toBe(offset);
            if (prepared === null) { throw new Error('Expected the dense source span'); }
            const head = prepared.records[0];
            const tail = prepared.records.at(-1);
            if (typeof tail === 'undefined') { throw new Error('Missing the first physical image'); }
            expect(head).toMatchObject({path: 'image8191.webp', compressionMethod: 0, packedLength: image.length});
            expect(tail).toMatchObject({path: 'image0.webp', compressionMethod: 8, packedLength: deflated.length});
            expect(new Uint8Array(await prepared.blob.slice(head.packedOffset, head.packedOffset + head.packedLength).arrayBuffer())).toEqual(image);
            const deflatedBody = new Uint8Array(await prepared.blob.slice(tail.packedOffset, tail.packedOffset + tail.packedLength).arrayBuffer());
            expect(new Uint8Array(inflateRawSync(deflatedBody))).toEqual(image);

            const corrupt = entryMap.get('image0.webp');
            if (typeof corrupt === 'undefined') { throw new Error('Missing test fixture metadata'); }
            corrupt.signature ^= 1;
            corrupt.signature >>>= 0;
            await expect(preparePackedSourceZipMedia(archive, requests, files, reader, () => {})).rejects.toThrow('CRC32');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('validates each batched filename against its ZIP central metadata', async () => {
        const first = entry(8);
        const second = entry(8);
        const wrongLocalName = encoder.encode('term_bank_2.json');
        const wrongHeader = Uint8Array.from(second.header);
        wrongHeader.set(wrongLocalName, 30);
        second.file.filename = 'term_bank_2.json';
        second.file.rawFilename = encoder.encode('term_bank_1.json');
        second.file.offset = first.header.length + first.payload.length;
        const archive = new TrackedBlob([first.header, first.payload, wrongHeader, second.payload, padding]);

        await expect(new RawZipPayloadReader(archive).readBatch([first.file, second.file], signal())).rejects.toThrow('local filename disagrees');
    });

    test.each(['signature', 'encrypted', 'method'])('rejects a malformed second batch header: %s', async (kind) => {
        const first = entry(8);
        const second = entry(8);
        second.file.filename = 'term_bank_2.json';
        second.file.rawFilename = encoder.encode(second.file.filename);
        second.header.set(second.file.rawFilename, 30);
        second.file.offset = first.header.length + first.payload.length;
        const view = new DataView(second.header.buffer);
        if (kind === 'signature') { view.setUint32(0, 0, true); }
        if (kind === 'encrypted') { view.setUint16(6, 1, true); }
        if (kind === 'method') { view.setUint16(8, 0, true); }
        const archive = new TrackedBlob([first.header, first.payload, second.header, second.payload, padding]);

        await expect(new RawZipPayloadReader(archive).readBatch([first.file, second.file], signal())).rejects.toThrow('Raw ZIP local header');
        expect(archive.ranges).toHaveLength(1);
    });

    test.each(['raw-filename', 'compressed-budget', 'uncompressed-budget', 'source-count', 'unsafe-offset'])('declines ineligible batches before I/O: %s', async (kind) => {
        const first = entry(8);
        const second = entry(8);
        let files = [first.file, second.file];
        if (kind === 'raw-filename') { Reflect.deleteProperty(second.file, 'rawFilename'); }
        if (kind === 'compressed-budget') {
            first.file.compressedSize = 3 * 1024 * 1024;
            second.file.compressedSize = 3 * 1024 * 1024;
        }
        if (kind === 'uncompressed-budget') {
            first.file.uncompressedSize = 3 * 1024 * 1024;
            second.file.uncompressedSize = 3 * 1024 * 1024;
        }
        if (kind === 'source-count') { files = Array.from({length: 1025}, () => first.file); }
        if (kind === 'unsafe-offset') { second.file.offset = Number.MAX_SAFE_INTEGER; }
        const archive = new TrackedBlob([first.header, first.payload, padding]);

        expect(await new RawZipPayloadReader(archive).readBatch(files, signal())).toBeNull();
        expect(archive.ranges).toEqual([]);
    });

    test('supports the maximum local extra field without reading an unknown filename allowance', async () => {
        const {header, payload, file} = entry(8, 65535);
        const archive = new TrackedBlob([header, payload, padding]);
        const batch = await new RawZipPayloadReader(archive).readBatch([file], signal());
        expect(batch?.sources[0].bytes).toEqual(payload);
        expect(archive.ranges).toEqual([[0, header.byteLength + payload.byteLength]]);
    });

    /* eslint-disable @stylistic/semi */
    test.each([0, 8])('omits unused local extra-field capacity from borrowed method-%s media ranges', async (method) => {
        const first = entry(method)
        const second = entry(method)
        second.file.offset = first.header.length + first.payload.length
        const archive = new TrackedBlob([first.header, first.payload, second.header, second.payload, padding])
        const batch = await new RawZipPayloadReader(archive).readBatch([second.file, first.file], signal(), () => false, true)
        const expectedLength = second.file.offset + second.header.length + second.payload.length

        expect(batch?.sources.map(({bytes}) => bytes)).toEqual([first.payload, second.payload])
        expect(batch?.sources.map(({archiveOffset}) => archiveOffset)).toEqual([first.header.length, second.file.offset + second.header.length])
        expect(batch?.sources[0].bytes.buffer).toBe(batch?.sources[1].bytes.buffer)
        expect(batch?.sources[0].bytes.buffer.byteLength).toBe(expectedLength)
        expect(batch?.rangeReadCount).toBe(1)
        expect(batch?.rangeReadBytes).toBe(expectedLength)
        expect(archive.ranges).toEqual([[0, expectedLength]])
    })

    test.each([0, 12, 65535])('keeps borrowed singleton ranges on one original read with %s extra bytes', async (extraLength) => {
        const {header, payload, file} = entry(8, extraLength)
        const archive = new TrackedBlob([header, payload, padding])
        const batch = await new RawZipPayloadReader(archive).readBatch([file], signal(), () => false, true)
        const originalLength = 30 + name.length + 65535 + payload.length

        expect(batch?.sources[0].bytes).toEqual(payload)
        expect(batch?.sources[0].archiveOffset).toBe(header.length)
        expect(batch?.sources[0].bytes.buffer.byteLength).toBe(originalLength)
        expect(batch?.rangeReadCount).toBe(1)
        expect(batch?.rangeReadBytes).toBe(originalLength)
        expect(archive.ranges).toEqual([[0, originalLength]])
    })

    test('keeps media batches with local extras on one original range read', async () => {
        const extraLength = 12
        const sources = contiguousEntries(1024, extraLength)
        let length = 0
        for (let i = 0; i < sources.length; ++i) {
            const source = sources[i]
            source.payload = new Uint8Array(1024).fill(i & 0xff)
            Object.assign(source.file, {
                offset: length,
                compressedSize: source.payload.length,
                uncompressedSize: source.payload.length,
                compressionMethod: 0,
                signature: crc32(source.payload),
            })
            const view = new DataView(source.header.buffer)
            view.setUint16(6, 0, true)
            view.setUint16(8, 0, true)
            view.setUint32(14, source.file.signature, true)
            view.setUint32(18, source.payload.length, true)
            view.setUint32(22, source.payload.length, true)
            const extraStart = 30 + source.file.rawFilename.length
            view.setUint16(extraStart, 0xcafe, true)
            view.setUint16(extraStart + 2, 8, true)
            length += source.header.length + source.payload.length
        }
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding])
        const batch = await new RawZipPayloadReader(archive).readBatch(sources.map(({file}) => file), signal(), () => false, true)
        const originalLength = length - extraLength + 65535

        expect(batch?.sources.map(({bytes}) => bytes)).toEqual(sources.map(({payload}) => payload))
        expect(batch?.rangeReadCount).toBe(1)
        expect(batch?.rangeReadBytes).toBe(originalLength)
        expect(archive.ranges).toEqual([[0, originalLength]])
    })

    test('keeps the original range when a later media entry breaks adjacency', async () => {
        const sources = contiguousEntries(3)
        const gap = new Uint8Array(16)
        sources[2].file.offset += gap.length
        const archive = new TrackedBlob([
            ...sources.slice(0, 2).flatMap(({header, payload}) => [header, payload]),
            gap,
            sources[2].header,
            sources[2].payload,
            padding,
        ])
        const batch = await new RawZipPayloadReader(archive).readBatch(sources.map(({file}) => file), signal(), () => false, true)
        const last = sources[2]
        const originalLength = last.file.offset + last.header.length + 65535 + last.payload.length

        expect(batch?.sources.map(({bytes}) => bytes)).toEqual(sources.map(({payload}) => payload))
        expect(batch?.rangeReadCount).toBe(1)
        expect(archive.ranges).toEqual([[0, originalLength]])
    })

    test('retries a contiguous media range once when only its last member has an extra field', async () => {
        const sources = entriesWithTrailingExtra(65535)
        const last = sources[1]
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding])
        const batch = await new RawZipPayloadReader(archive).readBatch(sources.map(({file}) => file), signal(), () => false, true)
        const firstLength = last.file.offset + 30 + last.file.rawFilename.length + last.payload.length
        const finalLength = last.file.offset + last.header.length + last.payload.length

        expect(batch?.sources.map(({bytes}) => bytes)).toEqual(sources.map(({payload}) => payload))
        expect(batch?.sources[1].archiveOffset).toBe(last.file.offset + last.header.length)
        expect(batch?.sources[0].bytes.buffer).toBe(batch?.sources[1].bytes.buffer)
        expect(batch?.sources[1].bytes.buffer.byteLength).toBe(finalLength)
        expect(batch?.rangeReadCount).toBe(2)
        expect(batch?.rangeReadBytes).toBe(firstLength + finalLength)
        expect(archive.ranges).toEqual([[0, firstLength], [0, finalLength]])
    })

    test('keeps separate borrowed ranges bounded across a large source gap', async () => {
        const first = entry(0)
        const second = entry(8)
        const gap = padding.slice(0, 512 * 1024)
        second.file.offset = first.header.length + first.payload.length + gap.size
        const archive = new TrackedBlob([first.header, first.payload, gap, second.header, second.payload, padding])
        const batch = await new RawZipPayloadReader(archive).readBatch([second.file, first.file], signal(), () => false, true)

        expect(batch?.sources.map(({bytes}) => bytes)).toEqual([first.payload, second.payload])
        expect(batch?.rangeReadCount).toBe(2)
        expect(archive.ranges).toEqual([
            [0, first.header.length + first.payload.length + 65535],
            [second.file.offset, second.file.offset + second.header.length + second.payload.length + 65535],
        ])
    })

    test('checks cancellation before extending a borrowed media range', async () => {
        const sources = entriesWithTrailingExtra(65535)
        const last = sources[1]
        const archive = new TrackedBlob([...sources.flatMap(({header, payload}) => [header, payload]), padding])
        let checks = 0
        await expect(new RawZipPayloadReader(archive).readBatch(sources.map(({file}) => file), signal(), () => ++checks === 2, true)).rejects.toThrow('cancelled')
        expect(archive.ranges).toEqual([[0, last.file.offset + 30 + last.file.rawFilename.length + last.payload.length]])
    })

    test('joins a cancelled borrowed media range extension before exposing bytes', async () => {
        const sources = entriesWithTrailingExtra(65535)
        const {archive, started, release} = delayedArchive([...sources.flatMap(({header, payload}) => [header, payload]), padding], 1)
        const controller = new AbortController()
        const pending = new RawZipPayloadReader(archive).readBatch(sources.map(({file}) => file), controller.signal, () => false, true)
        let settled = false
        const markSettled = () => { settled = true }
        void pending.then(markSettled, markSettled)
        await started
        const rejected = expect(pending).rejects.toMatchObject({name: 'AbortError'})
        try {
            controller.abort()
            await Promise.resolve()
            expect(settled).toBe(false)
        } finally {
            release()
        }
        await rejected
        expect(archive.ranges).toHaveLength(2)
    })

    test('validates local filenames after the borrowed range extension settles', async () => {
        const sources = entriesWithTrailingExtra(65535)
        const first = sources[0].file
        first.rawFilename = Uint8Array.from(first.rawFilename)
        const {archive, started, release} = delayedArchive([...sources.flatMap(({header, payload}) => [header, payload]), padding], 1)
        const pending = new RawZipPayloadReader(archive).readBatch(sources.map(({file}) => file), signal(), () => false, true)
        await started
        const rejected = expect(pending).rejects.toThrow('local filename disagrees')
        first.rawFilename[0] ^= 1
        release()
        await rejected
        expect(archive.ranges).toHaveLength(2)
    })

    test.each(['signature', 'encrypted', 'method', 'filename', 'name-length', 'extra-length', 'truncated-payload'])('preserves malformed borrowed-media rejection: %s', async (kind) => {
        const {header, payload, file} = entry(8)
        const view = new DataView(header.buffer)
        if (kind === 'signature') { view.setUint32(0, 0, true) }
        if (kind === 'encrypted') { view.setUint16(6, 1, true) }
        if (kind === 'method') { view.setUint16(8, 0, true) }
        if (kind === 'filename') { header[30] ^= 1 }
        if (kind === 'name-length') { view.setUint16(26, 65535, true) }
        if (kind === 'extra-length') { view.setUint16(28, 65535, true) }
        if (kind === 'truncated-payload') { ++file.compressedSize }
        file.offset = padding.size
        const archive = new TrackedBlob([padding, header, payload])

        await expect(new RawZipPayloadReader(archive).readBatch([file], signal(), () => false, true)).rejects.toThrow(/Raw ZIP/)
        expect(archive.ranges.every(([start, end]) => start === file.offset && end <= archive.size)).toBe(true)
    })
    /* eslint-enable @stylistic/semi */

    test.each([false, true])('joins a cancelled batch Blob read before exposing bytes (borrowed=%s)', async (borrowPayloadViews) => {
        const {header, payload, file} = entry(8);
        const {archive, started, release} = delayedArchive([header, payload, padding]);
        const controller = new AbortController();
        const pending = new RawZipPayloadReader(archive).readBatch([file], controller.signal, () => false, borrowPayloadViews);
        let settled = false;
        const markSettled = () => { settled = true; };
        void pending.then(markSettled, markSettled);
        await started;
        const rejected = expect(pending).rejects.toMatchObject({name: 'AbortError'});
        try {
            controller.abort();
            await Promise.resolve();
            expect(settled).toBe(false);
        } finally {
            release();
        }
        await rejected;
        expect(archive.ranges).toHaveLength(1);
    });

    test.each([0, 8])('reads an exact owned payload with method %i and skips unrelated bytes', async (method) => {
        const {header, payload, file} = entry(method, 65535);
        const archive = new TrackedBlob([header, payload, padding]);
        const reader = new RawZipPayloadReader(archive);
        const actual = await reader.read(file, signal());
        expect(actual).toEqual(payload);
        expect(method === 8 ? new Uint8Array(inflateRawSync(actual)) : actual).toEqual(content);
        expect(archive.ranges).toEqual([[0, 30 + name.length + payload.length], [header.length, header.length + payload.length]]);
        expect(actual.byteOffset).toBe(0);
        expect(actual.buffer.byteLength).toBe(actual.byteLength);
        actual.fill(0);
        expect(await reader.read(file, signal())).toEqual(payload);
    });
    test('reads a fixed header when central filename bytes are unavailable', async () => {
        const {header, payload, file} = entry(8, 12);
        const archive = new TrackedBlob([header, payload, padding]);
        const reader = new RawZipPayloadReader(archive);
        expect(await reader.read({...file, rawFilename: void 0}, signal())).toEqual(payload);
        expect(archive.ranges).toEqual([[0, 30], [header.length, header.length + payload.length]]);
    });
    test('bounds the coalesced metadata read at a truncated local name', async () => {
        const {header, file} = entry(0);
        const archive = new TrackedBlob([padding, header.subarray(0, 31)]);
        file.offset = padding.size;
        file.compressedSize = 0;
        const reader = new RawZipPayloadReader(archive);
        await expect(reader.read(file, signal())).rejects.toThrow('payload is out of bounds');
        expect(archive.ranges).toEqual([[file.offset, archive.size]]);
    });
    test('reads a local header beyond the old archive ceiling', async () => {
        const {header, payload, file} = entry(8);
        const archive = new TrackedBlob([padding, header, payload]);
        file.offset = padding.size;
        expect(await new RawZipPayloadReader(archive).read(file, signal())).toEqual(payload);
        expect(archive.ranges.every(([start]) => start >= padding.size)).toBe(true);
    });
    test.each(['signature', 'encrypted', 'method', 'filename', 'name-length', 'extra-length', 'truncated-payload'])('rejects malformed large entry: %s', async (kind) => {
        const {header, payload, file} = entry(8);
        const view = new DataView(header.buffer);
        if (kind === 'signature') { view.setUint32(0, 0, true); }
        if (kind === 'encrypted') { view.setUint16(6, 1, true); }
        if (kind === 'method') { view.setUint16(8, 0, true); }
        if (kind === 'filename') { header[30] ^= 1; }
        if (kind === 'name-length') { view.setUint16(26, 65535, true); }
        if (kind === 'extra-length') { view.setUint16(28, 65535, true); }
        if (kind === 'truncated-payload') { ++file.compressedSize; }
        file.offset = padding.size;
        const archive = new TrackedBlob([padding, header, payload]);
        await expect(new RawZipPayloadReader(archive).read(file, signal())).rejects.toThrow(/Raw ZIP/);
        expect(archive.ranges.every(([, end]) => end <= file.offset + 30 + name.length + file.compressedSize)).toBe(true);
    });
    test.each([-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER])('rejects invalid offset before I/O: %s', async (offset) => {
        const {header, payload, file} = entry(8);
        const archive = new TrackedBlob([header, payload, padding]);
        file.offset = offset;
        await expect(new RawZipPayloadReader(archive).read(file, signal())).rejects.toThrow('metadata');
        expect(archive.ranges).toEqual([]);
    });
    test('does not start I/O for an already cancelled request', async () => {
        const {header, payload, file} = entry(8);
        const archive = new TrackedBlob([header, payload, padding]);
        const controller = new AbortController();
        controller.abort();
        await expect(new RawZipPayloadReader(archive).read(file, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(archive.ranges).toEqual([]);
    });
    test('joins an in-flight real Blob read on disposal without starting its payload', async () => {
        const {header, payload, file} = entry(8);
        const {archive, started, release} = delayedArchive([header, payload, padding]);
        const reader = new RawZipPayloadReader(archive);
        const pool = new AbortableZipReadPool(async (value, abortSignal) => await reader.read(value, abortSignal));
        const pending = pool.read(file);
        await started;
        const rejected = expect(pending).rejects.toMatchObject({name: 'AbortError'});
        let disposed = false;
        const disposal = pool.dispose().then(() => { disposed = true; });
        await Promise.resolve();
        expect(disposed).toBe(false);
        release();
        await disposal;
        await rejected;
        expect(archive.ranges).toEqual([[0, 30 + name.length + payload.length]]);
    });
    test.each([2, 8])('retains the compressed-source budget on deviceMemory=%i', async (deviceMemory) => {
        const lowMemory = deviceMemory === 2;
        const admittedCount = lowMemory ? 8 : 4;
        const files = Array.from({length: lowMemory ? 12 : 4}, (_, i) => ({
            ...entry(8).file,
            filename: `term_bank_${i + 1}.json`,
            compressedSize: (lowMemory ? 8 : 32) * 1024 * 1024,
            uncompressedSize: 8 * 1024 * 1024,
        }));
        let reads = 0;
        const pipeline = new TermBankSourcePipeline({
            termFiles: files,
            enabled: true,
            deviceMemory,
            read: async () => { ++reads; return content; },
            readCompressed: async () => { ++reads; return content; },
        });
        expect(pipeline.createCompressedImportRunPlan(0)?.files).toHaveLength(admittedCount);
        ++files[admittedCount - 1].compressedSize;
        expect(pipeline.createCompressedImportRunPlan(0)).toBeNull();
        expect(reads).toBe(0);
        await pipeline.dispose();
    });
    test('rejects a single oversized compressed entry before reading it', async () => {
        const {header, payload, file} = entry(8);
        const archive = new TrackedBlob([header, payload, padding]);
        file.compressedSize = limit + 1;
        await expect(new RawZipPayloadReader(archive).read(file, signal())).rejects.toThrow('metadata');
        expect(archive.ranges).toEqual([]);
    });
    test('small Blob and ArrayBuffer paths retain owned payload copies', async () => {
        const {header, payload, file} = entry(8);
        const blob = new Blob([header, payload]);
        const buffer = await blob.arrayBuffer();
        const first = await new RawZipPayloadReader(buffer).read(file, signal());
        new Uint8Array(buffer).fill(0);
        expect(first).toEqual(payload);
        expect(await new RawZipPayloadReader(blob).read(file, signal())).toEqual(payload);
    });
    test('chunked prewarm reads native >= 8 MiB Blobs including entries crossing a 4 MiB boundary', async () => {
        const first = entry(8);
        const second = entry(8, 24);
        const boundary = 4 * 1024 * 1024;
        const firstOffset = 0;
        const pad1Length = boundary - (first.header.length + first.payload.length) - 12;
        const secondOffset = first.header.length + first.payload.length + pad1Length;
        const tailLength = (8 * 1024 * 1024) - (secondOffset + second.header.length + second.payload.length) + 1024;
        first.file.offset = firstOffset;
        second.file.offset = secondOffset;
        const blob = new Blob([
            first.header,
            first.payload,
            new Uint8Array(pad1Length),
            second.header,
            second.payload,
            new Uint8Array(tailLength),
        ]);
        const reader = new RawZipPayloadReader(blob);
        reader.prewarmWholeArchiveBytes();
        expect(reader.supportsCachedBatchReads()).toBe(true);
        const [firstBytes, secondBytes] = await Promise.all([
            reader.read(first.file, signal()),
            reader.read(second.file, signal()),
        ]);
        expect(firstBytes).toEqual(first.payload);
        expect(secondBytes).toEqual(second.payload);
        const batch = await reader.readBatch([first.file, second.file], signal(), () => false, 'cached-media');
        expect(batch?.sources.map(({bytes}) => bytes)).toEqual([first.payload, second.payload]);
    });
    test('chunked archive span reader rejects out-of-bounds spans with DictionarySourceIntegrityError and honors abort after second read', async () => {
        const first = entry(8, 32);
        const archive = new Blob([first.header, first.payload, new Uint8Array(8 * 1024 * 1024)]);
        const reader = new RawZipPayloadReader(archive);
        reader.prewarmWholeArchiveBytes();

        // Directly calling _readChunkedArchiveSpan or _ensureChunkedArchiveSlice out of bounds must fail cleanly.
        const readSpan = /** @type {(offset: number, len: number) => Promise<Uint8Array>} */ (
            Reflect.get(reader, '_readChunkedArchiveSpan').bind(reader)
        );
        const ensureSlice = /** @type {(index: number) => Promise<Uint8Array>} */ (
            Reflect.get(reader, '_ensureChunkedArchiveSlice').bind(reader)
        );
        await expect(readSpan(archive.size - 4, 16)).rejects.toThrow('out of bounds');
        await expect(readSpan(-1, 4)).rejects.toThrow('out of bounds');
        await expect(ensureSlice(999)).rejects.toThrow('out of bounds');
        await expect(ensureSlice(-1)).rejects.toThrow('out of bounds');

        // Abort before the second chunked span read settles must throw AbortError.
        const controller = new AbortController();
        let readCalls = 0;
        const origReadSpan = Reflect.get(reader, '_readChunkedArchiveSpan');
        Reflect.set(reader, '_readChunkedArchiveSpan', async (/** @type {number} */ off, /** @type {number} */ len) => {
            ++readCalls;
            const res = await origReadSpan.call(reader, off, len);
            if (readCalls === 2) { controller.abort(); }
            return res;
        });
        await expect(reader.read(first.file, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(readCalls).toBe(2);
    });
    test('stopPrefetch and dispose halt chunked archive prefetch and release slice buffers', async () => {
        const archive = new Blob([new Uint8Array(40 * 1024 * 1024)]);
        const reader = new RawZipPayloadReader(archive);
        const origSlice = Blob.prototype.slice;
        let sliceReads = 0;
        const sliceSpy = vi.spyOn(Blob.prototype, 'slice').mockImplementation((start, end, type) => {
            ++sliceReads;
            return origSlice.call(archive, start, end, type);
        });
        try {
            reader.prewarmWholeArchiveBytes();
            expect(reader.supportsCachedBatchReads()).toBe(true);
            const initialReads = sliceReads;
            expect(initialReads).toBeGreaterThan(0);
            expect(initialReads).toBeLessThan(10);
            reader.dispose();
            await new Promise((resolve) => { setTimeout(resolve, 20); });
            expect(sliceReads).toBe(initialReads);
            expect(reader.supportsCachedBatchReads()).toBe(false);
        } finally {
            sliceSpy.mockRestore();
        }
    });
    test('chunked prefetch stops pumping after a slice read error', async () => {
        const archive = new Blob([new Uint8Array(40 * 1024 * 1024)]);
        const reader = new RawZipPayloadReader(archive);
        let sliceReads = 0;
        const sliceSpy = vi.spyOn(Blob.prototype, 'slice').mockImplementation(() => {
            ++sliceReads;
            return /** @type {Blob} */ (/** @type {unknown} */ ({
                arrayBuffer: async () => { throw new Error('disk read failure'); },
            }));
        });
        try {
            reader.prewarmWholeArchiveBytes();
            const initialReads = sliceReads;
            expect(initialReads).toBeGreaterThan(0);
            expect(initialReads).toBeLessThan(10);
            await new Promise((resolve) => { setTimeout(resolve, 20); });
            expect(sliceReads).toBe(initialReads);
        } finally {
            sliceSpy.mockRestore();
        }
    });
    test('learns observed local extra field length on large ranged reads to avoid second reads on subsequent entries', async () => {
        const first = entry(8, 28);
        const second = entry(8, 28);
        const third = entry(8, 28);
        const gap = 1024;
        first.file.offset = 0;
        second.file.offset = first.header.length + first.payload.length + gap;
        third.file.offset = second.file.offset + second.header.length + second.payload.length + gap;
        const archive = new TrackedBlob([
            first.header,
            first.payload,
            new Uint8Array(gap),
            second.header,
            second.payload,
            new Uint8Array(gap),
            third.header,
            third.payload,
        ]);
        Object.defineProperty(archive, 'size', {value: 129 * 1024 * 1024});
        const reader = new RawZipPayloadReader(archive);
        expect(await reader.read(first.file, signal())).toEqual(first.payload);
        // First entry had 28-byte extra field so it needed 2 reads (header+payload, then exact payload).
        const readsAfterFirst = archive.ranges.length;
        expect(readsAfterFirst).toBe(2);
        // Subsequent entries use the learned 28-byte extra slack and complete in 1 read each.
        expect(await reader.read(second.file, signal())).toEqual(second.payload);
        expect(archive.ranges.length).toBe(readsAfterFirst + 1);
        expect(await reader.read(third.file, signal())).toEqual(third.payload);
        expect(archive.ranges.length).toBe(readsAfterFirst + 2);
    });
    test('admitContiguousTermBankPrefetch coalesces shuffled multi-run term banks without reading inter-run gaps', async () => {
        const extraLen = 28;
        const makeEntry = (/** @type {number} */ idx) => {
            const filename = `term_bank_${idx + 1}.json`;
            const rawFilename = encoder.encode(filename);
            const payload = new Uint8Array(256).fill(idx & 0xff);
            const header = new Uint8Array(30 + rawFilename.length + extraLen);
            const view = new DataView(header.buffer);
            view.setUint32(0, 0x04034b50, true);
            view.setUint16(8, 0, true);
            view.setUint16(18, payload.length, true);
            view.setUint16(22, payload.length, true);
            view.setUint16(26, rawFilename.length, true);
            view.setUint16(28, extraLen, true);
            header.set(rawFilename, 30);
            return {
                header,
                payload,
                file: {
                    filename,
                    rawFilename,
                    compressionMethod: 0,
                    compressedSize: payload.length,
                    uncompressedSize: payload.length,
                    signature: crc32(payload),
                    offset: 0,
                    encrypted: false,
                },
            };
        };
        const gap = new Uint8Array(512 * 1024);
        const run1 = Array.from({length: 4}, (_, i) => makeEntry(i));
        const run2 = Array.from({length: 4}, (_, i) => makeEntry(i + 4));
        /** @type {BlobPart[]} */
        const parts = [];
        let cursor = 0;
        for (const item of run1) {
            item.file.offset = cursor;
            parts.push(item.header, item.payload);
            cursor += item.header.length + item.payload.length;
        }
        const run1End = cursor;
        parts.push(gap);
        cursor += gap.byteLength;
        const run2Start = cursor;
        for (const item of run2) {
            item.file.offset = cursor;
            parts.push(item.header, item.payload);
            cursor += item.header.length + item.payload.length;
        }
        parts.push(padding);
        const archive = new Blob(parts);
        /** @type {Array<[number, number]>} */
        const ranges = [];
        const origSlice = Blob.prototype.slice;
        /**
         * @this {Blob}
         * @param {number} [start]
         * @param {number} [end]
         * @param {string} [type]
         * @returns {Blob}
         */
        const sliceOverride = function sliceOverrideImpl(start = 0, end = void 0, type = '') {
            const actualEnd = end ?? this.size;
            if (this === archive) { ranges.push([start, actualEnd]); }
            return origSlice.call(this, start, actualEnd, type);
        };
        const sliceSpy = vi.spyOn(Blob.prototype, 'slice').mockImplementation(sliceOverride);
        try {
            const reader = new RawZipPayloadReader(archive);
            const shuffled = [run2[3].file, run1[1].file, run2[0].file, run1[3].file, run2[2].file, run1[0].file, run2[1].file, run1[2].file];
            expect(reader.admitContiguousTermBankPrefetch(shuffled)).toBe(true);
            // Expect coalesced windows (one per contiguous run) that do not span the 512 KiB gap.
            // On low-capability hosts maxPrefetch is 1 so the second window starts on demand.
            expect(ranges.length).toBeGreaterThanOrEqual(1);
            expect(ranges.length).toBeLessThanOrEqual(2);
            expect(ranges[0][0]).toBe(0);
            expect(ranges[0][1]).toBeLessThanOrEqual(run1End + 256);
            if (ranges.length === 2) {
                expect(ranges[1][0]).toBe(run2Start);
            }
            for (const item of [...run1, ...run2]) {
                expect(await reader.read(item.file, signal())).toEqual(item.payload);
            }
            expect(ranges).toHaveLength(2);
            expect(ranges[1][0]).toBe(run2Start);
        } finally {
            sliceSpy.mockRestore();
        }
    });

    test('contiguous term window joins in-flight reads on abort and stops prefetch on error or stopPrefetch', async () => {
        const makeEntry = (/** @type {number} */ idx) => {
            const filename = `term_bank_${idx + 1}.json`;
            const rawFilename = encoder.encode(filename);
            const payload = new Uint8Array(256).fill(idx & 0xff);
            const header = new Uint8Array(30 + rawFilename.length);
            const view = new DataView(header.buffer);
            view.setUint32(0, 0x04034b50, true);
            view.setUint16(8, 0, true);
            view.setUint16(18, payload.length, true);
            view.setUint16(22, payload.length, true);
            view.setUint16(26, rawFilename.length, true);
            header.set(rawFilename, 30);
            return {
                header,
                payload,
                file: {
                    filename,
                    rawFilename,
                    compressionMethod: 0,
                    compressedSize: payload.length,
                    uncompressedSize: payload.length,
                    signature: crc32(payload),
                    offset: 0,
                    encrypted: false,
                },
            };
        };
        const gap = new Uint8Array(512 * 1024);
        const run1 = Array.from({length: 4}, (_, i) => makeEntry(i));
        const run2 = Array.from({length: 4}, (_, i) => makeEntry(i + 4));
        /** @type {BlobPart[]} */
        const parts = [];
        let cursor = 0;
        for (const item of run1) {
            item.file.offset = cursor;
            parts.push(item.header, item.payload);
            cursor += item.header.length + item.payload.length;
        }
        parts.push(gap);
        cursor += gap.byteLength;
        for (const item of run2) {
            item.file.offset = cursor;
            parts.push(item.header, item.payload);
            cursor += item.header.length + item.payload.length;
        }
        parts.push(padding);
        const archive = new Blob(parts);
        /** @type {Array<{start: number, end: number}>} */
        const ranges = [];
        /** @type {() => void} */
        let releaseFirst = () => {};
        const origSlice = Blob.prototype.slice;
        /**
         * @this {Blob}
         * @param {number} [start]
         * @param {number} [end]
         * @param {string} [type]
         * @returns {Blob}
         */
        const sliceOverride = function sliceImpl(start = 0, end = void 0, type = '') {
            const actualEnd = end ?? this.size;
            const sliced = origSlice.call(this, start, actualEnd, type);
            if (this === archive) {
                const idx = ranges.length;
                ranges.push({start, end: actualEnd});
                if (idx === 0) {
                    const origAb = sliced.arrayBuffer.bind(sliced);
                    sliced.arrayBuffer = () => new Promise((resolve) => {
                        releaseFirst = () => { void origAb().then(resolve); };
                    });
                }
            }
            return sliced;
        };
        const sliceSpy = vi.spyOn(Blob.prototype, 'slice').mockImplementation(sliceOverride);
        const origNav = globalThis.navigator;
        try {
            Object.defineProperty(globalThis, 'navigator', {
                value: {hardwareConcurrency: 2, deviceMemory: 4},
                configurable: true,
            });
            const reader = new RawZipPayloadReader(archive);
            expect(reader.admitContiguousTermBankPrefetch([...run1, ...run2].map((e) => e.file))).toBe(true);
            const controller = new AbortController();
            const pendingReads = run1.map((item) => reader.read(item.file, controller.signal));
            controller.abort(new DOMException('Cancelled', 'AbortError'));
            let settled = false;
            const joined = Promise.allSettled(pendingReads).then((res) => {
                settled = true;
                return res;
            });
            await Promise.resolve();
            await Promise.resolve();
            expect(settled).toBe(false);
            const rangesBeforeRelease = ranges.length;
            releaseFirst();
            const results = await joined;
            expect(results.every((r) => r.status === 'rejected')).toBe(true);
            expect(ranges.length).toBe(rangesBeforeRelease);
            // Calling stopPrefetch forces unstarted window 2 to fall back to single-entry Blob reads.
            reader.stopPrefetch();
            const beforeFallback = ranges.length;
            expect(await reader.read(run2[0].file, signal())).toEqual(run2[0].payload);
            expect(ranges.length).toBeGreaterThan(beforeFallback);
            expect(ranges[ranges.length - 1].end - ranges[ranges.length - 1].start).toBeLessThan(run2[0].header.length + run2[0].payload.length + 512);
        } finally {
            Object.defineProperty(globalThis, 'navigator', {
                value: origNav,
                configurable: true,
            });
            sliceSpy.mockRestore();
        }
    });

    test('isNativeReadableBlob accepts native Blobs/Files and rejects subclasses or patched properties', () => {
        const nativeBlob = new Blob([new Uint8Array(64)]);
        expect(isNativeReadableBlob(nativeBlob)).toBe(true);
        if (typeof File === 'function') {
            expect(isNativeReadableBlob(new File([new Uint8Array(64)], 'dict.zip'))).toBe(true);
        }
        expect(isNativeReadableBlob(new Blob([new Uint8Array(10)]))).toBe(false);
        expect(isNativeReadableBlob(new ArrayBuffer(64))).toBe(false);
        expect(isNativeReadableBlob(new TrackedBlob([new Uint8Array(64)]))).toBe(false);
        const patchedSlice = new Blob([new Uint8Array(64)]);
        Object.defineProperty(patchedSlice, 'slice', {value: () => new Blob([])});
        expect(isNativeReadableBlob(patchedSlice)).toBe(false);
        const patchedArrayBuffer = new Blob([new Uint8Array(64)]);
        Object.defineProperty(patchedArrayBuffer, 'arrayBuffer', {value: async () => new ArrayBuffer(0)});
        expect(isNativeReadableBlob(patchedArrayBuffer)).toBe(false);
        const patchedSize = new Blob([new Uint8Array(64)]);
        Object.defineProperty(patchedSize, 'size', {value: 64});
        expect(isNativeReadableBlob(patchedSize)).toBe(false);
    });

    test('TermBankSourcePipeline attaches directBlobSource only for large native Blobs with large average banks', () => {
        const makeEntries = (/** @type {number} */ compressedSize) => {
            const list = [0, 1, 2, 3].map((i) => ({
                file: {
                    filename: `term_bank_${i + 1}.json`,
                    rawFilename: name,
                    offset: i * (compressedSize + 64),
                    compressionMethod: /** @type {0|8} */ (8),
                    compressedSize,
                    uncompressedSize: compressedSize * 2,
                    signature: 0x12345678,
                    getData: () => {},
                },
            }));
            return list.map((item) => item.file);
        };
        const pad1MiB = new Uint8Array(1024 * 1024);
        const pad64MiB = Array.from({length: 64}, () => pad1MiB);
        const makePipeline = (/** @type {Blob} */ archive, /** @type {ReturnType<typeof makeEntries>} */ files) => new TermBankSourcePipeline({
            termFiles: files,
            enabled: true,
            read: async () => new Uint8Array(),
            readCompressed: async () => new Uint8Array(),
            directArchive: archive,
        });

        // 1. Small native Blob (< 64 MiB) -> omitted.
        const smallFiles = makeEntries(32);
        const smallPlan = makePipeline(new Blob([pad1MiB]), smallFiles).createCompressedImportRunPlan(0);
        expect(smallPlan?.directBlobSource).toBeUndefined();

        // 2. Large native Blob (>= 64 MiB) with small banks (< 512 KiB/bank) -> omitted.
        const largeSmallBanksFiles = makeEntries(32);
        const largeSmallBanksPlan = makePipeline(new Blob(pad64MiB), largeSmallBanksFiles).createCompressedImportRunPlan(0);
        expect(largeSmallBanksPlan?.directBlobSource).toBeUndefined();

        // 3. Large native Blob (>= 64 MiB) with large banks (>= 512 KiB/bank) -> attached.
        const largeFiles = makeEntries(512 * 1024);
        const nativeArchive = new Blob(pad64MiB);
        const directPlan = makePipeline(nativeArchive, largeFiles).createCompressedImportRunPlan(0);
        expect(directPlan?.directBlobSource?.archive).toBe(nativeArchive);
        expect(directPlan?.directBlobSource?.entries).toHaveLength(4);
        expect(directPlan?.directBlobSource?.entries.map((e) => e.offset)).toEqual(largeFiles.map((f) => f.offset));

        // 4. Large TrackedBlob subclass (>= 64 MiB, >= 512 KiB/bank) -> omitted.
        const trackedLargeFiles = makeEntries(512 * 1024);
        const trackedArchive = new TrackedBlob(pad64MiB);
        const trackedPlan = makePipeline(trackedArchive, trackedLargeFiles).createCompressedImportRunPlan(0);
        expect(trackedPlan?.directBlobSource).toBeUndefined();

        // 5. Large native Blob (>= 24 MiB) with VNDB-shaped banks (>= 8 MiB total, >= 64 KiB/bank avg) -> attached.
        const vndbBankSize = 128 * 1024;
        const vndbBankCount = 128; // 16 MiB total
        const vndbFiles = Array.from({length: vndbBankCount}, (_, i) => ({
            filename: `term_bank_${i + 1}.json`,
            rawFilename: name,
            offset: i * (vndbBankSize + 64),
            compressionMethod: /** @type {0|8} */ (8),
            compressedSize: vndbBankSize,
            uncompressedSize: vndbBankSize * 4,
            signature: 0x12345678,
            getData: () => {},
        }));
        const vndbArchive = new Blob(pad64MiB);
        const vndbPlan = makePipeline(vndbArchive, vndbFiles).createCompressedImportRunPlan(0);
        expect(vndbPlan?.directBlobSource?.archive).toBe(vndbArchive);
        expect(vndbPlan?.directBlobSource?.entries).toHaveLength(vndbBankCount);

        // 6. Medium native Blob (12 MiB, >= 8 MiB total compressed, >= 64 KiB/bank avg) -> attached.
        const medBankSize = 256 * 1024;
        const medBankCount = 40; // 10 MiB total
        const medFiles = Array.from({length: medBankCount}, (_, i) => ({
            filename: `term_bank_${i + 1}.json`,
            rawFilename: name,
            offset: i * (medBankSize + 64),
            compressionMethod: /** @type {0|8} */ (8),
            compressedSize: medBankSize,
            uncompressedSize: medBankSize * 8,
            signature: 0x12345678,
            getData: () => {},
        }));
        const medArchive = new Blob(Array.from({length: 12}, () => pad1MiB));
        const medPlan = makePipeline(medArchive, medFiles).createCompressedImportRunPlan(0);
        expect(medPlan?.directBlobSource?.archive).toBe(medArchive);
        expect(medPlan?.directBlobSource?.entries).toHaveLength(medBankCount);

        // 7. Sub-threshold native Blob (< 8 MiB) -> omitted.
        const subArchive = new Blob(Array.from({length: 7}, () => pad1MiB));
        const subFiles = Array.from({length: 20}, (_, i) => ({
            filename: `term_bank_${i + 1}.json`,
            rawFilename: name,
            offset: i * (medBankSize + 64),
            compressionMethod: /** @type {0|8} */ (8),
            compressedSize: medBankSize,
            uncompressedSize: medBankSize * 4,
            signature: 0x12345678,
            getData: () => {},
        }));
        const subPlan = makePipeline(subArchive, subFiles).createCompressedImportRunPlan(0);
        expect(subPlan?.directBlobSource).toBeUndefined();
    });
});
