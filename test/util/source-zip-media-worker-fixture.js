/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {crc32, deflateRawSync} from 'node:zlib';

const IMAGE_COUNT = 8192;
const PADDING_BYTES = 128 * 1024 * 1024;

/**
 * A dense ZIP with real image headers and payloads. The unrelated trailing
 * padding entry is virtual, as in the existing dense-directory fixtures.
 * @param {string} mode
 * @returns {Blob|null}
 */
export function createSourceZipMediaWorkerArchive(mode) {
    if (mode === 'non-blob') { return null; }
    if (mode === 'small-archive') { return new Blob(['Not an admitted dense ZIP']); }
    const encoder = new TextEncoder();
    const image = Uint8Array.from({length: 512}, (_, i) => i & 7);
    const storedDeflate = new Uint8Array(image.length + 5);
    storedDeflate[0] = 1;
    const deflateView = new DataView(storedDeflate.buffer);
    deflateView.setUint16(1, image.length, true);
    deflateView.setUint16(3, image.length ^ 0xffff, true);
    storedDeflate.set(image, 5);
    const compressed = new Uint8Array(deflateRawSync(image));
    const checksum = crc32(image);
    /** @type {BlobPart[]} */
    const payloadParts = [];
    /** @type {BlobPart[]} */
    const directoryParts = [];
    let offset = 0;
    for (let i = 0; i <= IMAGE_COUNT; ++i) {
        const padding = i === IMAGE_COUNT;
        const filename = padding ? 'padding.bin' : `${mode === 'namespace' && i === 1 ? 'other' : 'img'}/cc${i + 1}.webp`;
        const rawName = encoder.encode(filename);
        const method = padding || i % 2 === 1 ? 0 : 8;
        const payload = i === 0 ? compressed : (method === 0 ? image : storedDeflate);
        const compressedSize = padding ? PADDING_BYTES : payload.byteLength;
        const signature = padding ? 0 : (mode === 'crc' && i === 0 ? (checksum ^ 1) >>> 0 : checksum);
        const local = new Uint8Array(30 + rawName.byteLength);
        const localView = new DataView(local.buffer);
        localView.setUint32(0, mode === 'local-header' && i === IMAGE_COUNT - 1 ? 0 : 0x04034b50, true);
        localView.setUint16(8, method, true);
        localView.setUint32(14, signature, true);
        localView.setUint32(18, compressedSize, true);
        localView.setUint32(22, padding ? PADDING_BYTES : image.byteLength, true);
        localView.setUint16(26, rawName.byteLength, true);
        local.set(rawName, 30);
        payloadParts.push(local);
        if (!padding) { payloadParts.push(payload); }
        const central = new Uint8Array(46 + rawName.byteLength);
        const centralView = new DataView(central.buffer);
        centralView.setUint32(0, 0x02014b50, true);
        centralView.setUint16(10, method, true);
        centralView.setUint32(16, signature, true);
        centralView.setUint32(20, compressedSize, true);
        centralView.setUint32(24, padding ? PADDING_BYTES : image.byteLength, true);
        centralView.setUint16(28, rawName.byteLength, true);
        centralView.setUint32(42, offset, true);
        central.set(rawName, 46);
        directoryParts.push(central);
        offset += local.byteLength + compressedSize;
    }
    const payloads = new Blob(payloadParts);
    const directory = new Blob(directoryParts);
    const end = new Uint8Array(22);
    const endView = new DataView(end.buffer);
    endView.setUint32(0, mode === 'directory' ? 0 : 0x06054b50, true);
    endView.setUint16(8, IMAGE_COUNT + 1, true);
    endView.setUint16(10, IMAGE_COUNT + 1, true);
    endView.setUint32(12, directory.size, true);
    endView.setUint32(16, offset, true);
    return new SparseMediaWorkerArchive(payloads, new Blob([directory, end]), offset);
}

class SparseMediaWorkerArchive extends Blob {
    /**
     * @param {Blob} payloads
     * @param {Blob} trailer
     * @param {number} directoryOffset
     */
    constructor(payloads, trailer, directoryOffset) {
        super();
        this.payloads = payloads;
        this.trailer = trailer;
        this.directoryOffset = directoryOffset;
    }

    /** @override */
    get size() { return this.directoryOffset + this.trailer.size; }

    /**
     * @override
     * @param {number} [start]
     * @param {number} [end]
     * @param {string} [type]
     */
    slice(start = 0, end = this.size, type = '') {
        if (start >= this.directoryOffset && end <= this.size) {
            return this.trailer.slice(start - this.directoryOffset, end - this.directoryOffset, type);
        }
        if (start >= 0 && start <= this.payloads.size && end <= this.payloads.size + 0xffff) {
            return new Blob([
                this.payloads.slice(start, Math.min(end, this.payloads.size)),
                new Uint8Array(Math.max(0, end - this.payloads.size)),
            ], {type});
        }
        throw new Error(`Unexpected sparse ZIP read at ${start}:${end}`);
    }
}
