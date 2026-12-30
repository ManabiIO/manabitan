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

import {DenseZipFileMap} from './dense-zip-file-map.js';
import {createDenseZipFilenameDecoder} from './dense-zip-filenames.js';

const WASM_CD_MIN_ENTRIES = 1024;

/**
 * Ephemeral WASM instance for central directory parsing so it never collides
 * with an active term-bank parser heap or retains memory after indexing.
 * @param {() => Promise<WebAssembly.Module|null>} compileWasmModule
 * @returns {Promise<{memory: WebAssembly.Memory, wasm_reset_heap: () => void, wasm_alloc: (size: number) => number, parse_dense_zip_cd_strict: (...args: number[]) => number}|null>}
 */
async function getDenseZipCdWasm(compileWasmModule) {
    try {
        const module = await compileWasmModule();
        if (module === null) { return null; }
        const exports = new WebAssembly.Instance(module, {}).exports;
        if (
            !(exports.memory instanceof WebAssembly.Memory) ||
            typeof exports.wasm_reset_heap !== 'function' ||
            typeof exports.wasm_alloc !== 'function' ||
            typeof exports.parse_dense_zip_cd_strict !== 'function'
        ) {
            return null;
        }
        return /** @type {{memory: WebAssembly.Memory, wasm_reset_heap: () => void, wasm_alloc: (size: number) => number, parse_dense_zip_cd_strict: (...args: number[]) => number}} */ (exports);
    } catch (_) {
        return null;
    }
}

/**
 * Best-effort idle warmup of `parse_dense_zip_cd_strict` on an ephemeral
 * instance so V8 TurboFan tiers up the shared module before the first import.
 * @param {() => Promise<WebAssembly.Module|null>} compileWasmModule
 * @returns {Promise<void>}
 */
export async function prewarmDenseZipCdWasm(compileWasmModule) {
    try {
        const wasmCd = await getDenseZipCdWasm(compileWasmModule);
        if (wasmCd === null) { return; }
        const count = 256;
        const nameLen = 16;
        const recBytes = 46 + nameLen;
        const cdBytes = count * recBytes;
        const cd = new Uint8Array(cdBytes);
        const dv = new DataView(cd.buffer);
        let localOffset = 0;
        for (let i = 0; i < count; ++i) {
            const base = i * recBytes;
            dv.setUint32(base, 0x02014b50, true);
            dv.setUint16(base + 10, 0, true);
            dv.setUint32(base + 20, 4, true);
            dv.setUint32(base + 24, 4, true);
            dv.setUint16(base + 28, nameLen, true);
            dv.setUint32(base + 42, localOffset, true);
            const name = `img/w${String(i).padStart(6, '0')}.webp`;
            for (let k = 0; k < nameLen; ++k) {
                cd[base + 46 + k] = name.charCodeAt(k);
            }
            localOffset += 30 + nameLen + 4;
        }
        const hashSlotsCount = 512;
        wasmCd.wasm_reset_heap();
        const cdPtr = wasmCd.wasm_alloc(cdBytes);
        const metaPtr = wasmCd.wasm_alloc(count * 24);
        const fnPtr = wasmCd.wasm_alloc(count * nameLen);
        const hsPtr = wasmCd.wasm_alloc(hashSlotsCount * 4);
        const outPtr = wasmCd.wasm_alloc(12);
        if (cdPtr === 0 || metaPtr === 0 || fnPtr === 0 || hsPtr === 0 || outPtr === 0) { return; }
        new Uint8Array(wasmCd.memory.buffer, cdPtr, cdBytes).set(cd);
        for (let pass = 0; pass < 16; ++pass) {
            new Uint32Array(wasmCd.memory.buffer, hsPtr, hashSlotsCount).fill(0);
            wasmCd.parse_dense_zip_cd_strict(
                cdPtr,
                cdBytes,
                count,
                localOffset,
                metaPtr,
                fnPtr,
                count * nameLen,
                hsPtr,
                hashSlotsCount - 1,
                1,
                outPtr,
                outPtr + 4,
                outPtr + 8,
            );
        }
        wasmCd.wasm_reset_heap();
    } catch (_) {
        // Best-effort idle warmup; real imports handle errors normally.
    }
}

const SEARCH_BYTES = 98;
const LOCAL_HEADER_BYTES = 30;
const DIRECTORY_HEADER_BYTES = 46;
const MAX_ENTRIES = 250_000;
const MIN_ENTRIES = 8192;
const MAX_DIRECTORY_BYTES = 24 * 1024 * 1024;
const MIN_ARCHIVE_BYTES = 128 * 1024 * 1024;
const SMALL_ARCHIVE_MIN_BYTES = 1024 * 1024;
const SMALL_ARCHIVE_TAIL_BYTES = 64 * 1024;
const UINT32_MAX = 0xffffffff;

/** @typedef {{filename: string, rawFilename: Uint8Array, offset: number, compressedSize: number, uncompressedSize: number, compressionMethod: 0|8, signature: number, encrypted: false, directory: false}} DenseZipEntry */
/** @typedef {(this: DenseZipEntry, writer: import('@zip.js/zip.js').Writer<unknown>|import('@zip.js/zip.js').WritableWriter, options?: import('@zip.js/zip.js').EntryGetDataOptions) => Promise<unknown>} DenseZipEntryReader */

/**
 * Read a narrow single-disk ZIP directory with plain printable ASCII names.
 * The ordinary reader still handles ZIP variants and all local payload checks.
 * @param {Blob} archive
 * @param {() => void} [checkCancellation]
 * @returns {Promise<DenseZipEntry[]|null>}
 */
export async function readDenseZipDirectory(archive, checkCancellation = () => {}) {
    return /** @type {DenseZipEntry[]|null} */ (await readDenseZipDirectoryInternal(archive, checkCancellation, null));
}

/* eslint-disable @stylistic/semi */
/**
 * Read the same checked catalog while retaining compact metadata for members
 * which the importer may never open. The media worker keeps the array API.
 * @param {Blob} archive
 * @param {DenseZipEntryReader} getData
 * @param {() => void} [checkCancellation]
 * @param {{allowSmallArchive?: boolean, compileWasmModule?: () => Promise<WebAssembly.Module|null>}} [options]
 * @returns {Promise<DenseZipFileMap|null>}
 */
export async function readDenseZipFileMap(archive, getData, checkCancellation = () => {}, options = {}) {
    return /** @type {DenseZipFileMap|null} */ (await readDenseZipDirectoryInternal(
        archive,
        checkCancellation,
        getData,
        options.allowSmallArchive === true,
        typeof options.compileWasmModule === 'function' ? options.compileWasmModule : null,
    ))
}
/* eslint-enable @stylistic/semi */

/**
 * @param {Blob} archive
 * @param {() => void} checkCancellation
 * @param {DenseZipEntryReader|null} getData
 * @param {boolean} [allowSmallArchive=false]
 * @param {(() => Promise<WebAssembly.Module|null>)|null} [compileWasmModule=null]
 * @returns {Promise<DenseZipEntry[]|DenseZipFileMap|null>}
 * @throws {Error} If an otherwise valid directory contains duplicate names.
 */
async function readDenseZipDirectoryInternal(archive, checkCancellation, getData, allowSmallArchive = false, compileWasmModule = null) {
    const allowRelaxedLayout = allowSmallArchive && archive.size >= SMALL_ARCHIVE_MIN_BYTES;
    const useSmallArchive = allowRelaxedLayout && archive.size < MIN_ARCHIVE_BYTES;
    if (!allowRelaxedLayout && archive.size < MIN_ARCHIVE_BYTES) { return null; }
    const searchBytes = useSmallArchive ? Math.min(archive.size, SMALL_ARCHIVE_TAIL_BYTES) : SEARCH_BYTES;
    const tailStart = archive.size - searchBytes;
    checkCancellation();
    const tailBuffer = await archive.slice(tailStart).arrayBuffer();
    const tail = new DataView(tailBuffer);
    checkCancellation();
    const eocd = tail.byteLength - 22;
    if (
        tail.byteLength !== searchBytes ||
        eocd < 0 ||
        tail.getUint32(eocd, true) !== 0x06054b50 ||
        tail.getUint32(eocd + 4, true) !== 0 ||
        tail.getUint16(eocd + 20, true) !== 0
    ) { return null; }

    let count = tail.getUint16(eocd + 10, true);
    if (tail.getUint16(eocd + 8, true) !== count) { return null; }
    let length = tail.getUint32(eocd + 12, true);
    let offset = tail.getUint32(eocd + 16, true);
    let directoryEnd = tailStart + eocd;
    if (count === 0xffff || offset === UINT32_MAX || length === UINT32_MAX) {
        const locator = eocd - 20;
        const zip64 = locator - 56;
        if (
            zip64 < 0 ||
            tail.getUint32(locator, true) !== 0x07064b50 ||
            tail.getUint32(locator + 4, true) !== 0 ||
            tail.getBigUint64(locator + 8, true) !== BigInt(tailStart + zip64) ||
            tail.getUint32(locator + 16, true) !== 1 ||
            tail.getUint32(zip64, true) !== 0x06064b50 ||
            tail.getBigUint64(zip64 + 4, true) !== 44n ||
            tail.getBigUint64(zip64 + 16, true) !== 0n
        ) { return null; }
        const fullCount = tail.getBigUint64(zip64 + 32, true);
        const fullLength = tail.getBigUint64(zip64 + 40, true);
        const fullOffset = tail.getBigUint64(zip64 + 48, true);
        if (
            tail.getBigUint64(zip64 + 24, true) !== fullCount ||
            (count !== 0xffff && BigInt(count) !== fullCount) ||
            (length !== UINT32_MAX && BigInt(length) !== fullLength) ||
            (offset !== UINT32_MAX && BigInt(offset) !== fullOffset) ||
            fullCount > BigInt(MAX_ENTRIES) ||
            fullLength > BigInt(MAX_DIRECTORY_BYTES) ||
            fullOffset > BigInt(archive.size)
        ) { return null; }
        count = Number(fullCount);
        length = Number(fullLength);
        offset = Number(fullOffset);
        directoryEnd = tailStart + zip64;
    }
    const minEntries = allowRelaxedLayout ? 1 : MIN_ENTRIES;
    if (
        count < minEntries || count > MAX_ENTRIES ||
        length < count * (DIRECTORY_HEADER_BYTES + 1) ||
        length > MAX_DIRECTORY_BYTES ||
        offset + length !== directoryEnd
    ) { return null; }

    const useWasmCd = (
        getData !== null &&
        compileWasmModule !== null &&
        count >= WASM_CD_MIN_ENTRIES &&
        offset <= UINT32_MAX &&
        length <= MAX_DIRECTORY_BYTES
    );
    const wasmCdPromise = useWasmCd && compileWasmModule !== null ? getDenseZipCdWasm(compileWasmModule) : null;
    /** @type {Uint8Array} */
    let bytes;
    if (useSmallArchive && offset >= tailStart) {
        bytes = new Uint8Array(tailBuffer, offset - tailStart, length);
    } else {
        const dir = await archive.slice(offset, directoryEnd).arrayBuffer();
        checkCancellation();
        if (dir.byteLength !== length) { return null; }
        bytes = new Uint8Array(dir);
    }
    /* eslint-disable @stylistic/semi */
    // This narrow directory has no extra fields or comments. Filename views
    // retain a compact arena so catalog entries can release central headers.
    const filenameBytes = new Uint8Array(length - count * DIRECTORY_HEADER_BYTES)
    const fileMap = getData === null ? null : new DenseZipFileMap(count, filenameBytes, getData)
    if (fileMap !== null) { fileMap.beginDirectoryIndex() }
    const indexState = fileMap !== null ? fileMap.getStreamingIndexState() : null
    const indexMetadata = indexState !== null ? indexState.metadata : null
    const indexHashSlots = indexState !== null ? indexState.hashSlots : null
    const indexHashMask = indexState !== null ? indexState.hashMask : 0
    const indexHashTagged = indexState !== null ? indexState.hashTagged : false
    /** @type {string|null} */
    let duplicateFilename = null
    /** @type {DenseZipEntry[]} */
    const entries = [];
    let position = 0;
    let localEnd = 0;
    let filenamePosition = 0
    let fileRow = 0
    /** @type {Set<string>|null} */
    let seenDirectories = null
    /** @type {string|null} */
    let duplicateDirectory = null
    let wasmParsed = false;
    if (
        wasmCdPromise !== null &&
        indexMetadata !== null &&
        indexHashSlots !== null
    ) {
        const wasmCd = await wasmCdPromise;
        checkCancellation();
        if (wasmCd !== null) {
            try {
                wasmCd.wasm_reset_heap();
                const cdPtr = wasmCd.wasm_alloc(bytes.byteLength);
                const metaBytes = count * 24;
                const metaPtr = wasmCd.wasm_alloc(metaBytes);
                const fnCap = filenameBytes.byteLength;
                const fnPtr = wasmCd.wasm_alloc(Math.max(1, fnCap));
                const hsBytes = indexHashSlots.byteLength;
                const hsPtr = wasmCd.wasm_alloc(hsBytes);
                const outPtr = wasmCd.wasm_alloc(12);
                if (cdPtr !== 0 && metaPtr !== 0 && fnPtr !== 0 && hsPtr !== 0 && outPtr !== 0) {
                    new Uint8Array(wasmCd.memory.buffer, cdPtr, bytes.byteLength).set(bytes);
                    new Uint8Array(wasmCd.memory.buffer, hsPtr, hsBytes).fill(0);
                    const rc = wasmCd.parse_dense_zip_cd_strict(
                        cdPtr,
                        bytes.byteLength,
                        count,
                        offset,
                        metaPtr,
                        fnPtr,
                        fnCap,
                        hsPtr,
                        indexHashMask,
                        indexHashTagged ? 1 : 0,
                        outPtr,
                        outPtr + 4,
                        outPtr + 8,
                    );
                    if (rc >= 0) {
                        const outView = new DataView(wasmCd.memory.buffer, outPtr, 12);
                        const dupStart = outView.getUint32(0, true);
                        const dupEnd = outView.getUint32(4, true);
                        const fnLen = outView.getUint32(8, true);
                        indexMetadata.set(new Uint32Array(wasmCd.memory.buffer, metaPtr, count * 6));
                        if (fnLen > 0) {
                            filenameBytes.set(new Uint8Array(wasmCd.memory.buffer, fnPtr, fnLen));
                        }
                        indexHashSlots.set(new Uint32Array(wasmCd.memory.buffer, hsPtr, indexHashSlots.length));
                        if (rc === 1 && fileMap !== null) {
                            fileMap.recordStreamingDuplicate(dupStart, dupEnd);
                        }
                        fileRow = count;
                        filenamePosition = fnLen;
                        position = length;
                        localEnd = offset;
                        wasmParsed = true;
                    }
                }
            } catch (_) {
                // Fall through cleanly to JS directory parser.
            }
        }
    }
    if (!wasmParsed) {
        for (let row = 0; row < count; ++row) {
            if (
                position > length - DIRECTORY_HEADER_BYTES ||
                ((bytes[position] | (bytes[position + 1] << 8) | (bytes[position + 2] << 16) | (bytes[position + 3] << 24)) >>> 0) !== 0x02014b50
            ) { return null; }
            const flags = bytes[position + 8] | (bytes[position + 9] << 8);
            const compressionMethod = bytes[position + 10] | (bytes[position + 11] << 8);
            const signature = (bytes[position + 16] | (bytes[position + 17] << 8) | (bytes[position + 18] << 16) | (bytes[position + 19] << 24)) >>> 0;
            const compressedSize = (bytes[position + 20] | (bytes[position + 21] << 8) | (bytes[position + 22] << 16) | (bytes[position + 23] << 24)) >>> 0;
            const uncompressedSize = (bytes[position + 24] | (bytes[position + 25] << 8) | (bytes[position + 26] << 16) | (bytes[position + 27] << 24)) >>> 0;
            const filenameLength = bytes[position + 28] | (bytes[position + 29] << 8);
            const extraLength = bytes[position + 30] | (bytes[position + 31] << 8);
            const commentLength = bytes[position + 32] | (bytes[position + 33] << 8);
            const filenameStart = position + DIRECTORY_HEADER_BYTES;
            const filenameEnd = filenameStart + filenameLength;
            const recordEnd = filenameEnd + extraLength + commentLength;
            const localOffset = (bytes[position + 42] | (bytes[position + 43] << 8) | (bytes[position + 44] << 16) | (bytes[position + 45] << 24)) >>> 0;
            const isDirectory = (bytes[position + 38] & 0x10) !== 0 || (filenameLength > 0 && bytes[filenameEnd - 1] === 0x2f);
            const flagsValid = (compressionMethod === 8 || allowRelaxedLayout) ?
            ((flags & ~0x806) === 0) :
            (flags === 0 || flags === 0x800);
            if (
                !flagsValid ||
                (compressionMethod !== 0 && compressionMethod !== 8) ||
                uncompressedSize === UINT32_MAX ||
                filenameLength === 0 || recordEnd > length ||
                commentLength !== 0 ||
                (bytes[position + 34] | bytes[position + 35]) !== 0 ||
                localOffset + LOCAL_HEADER_BYTES + filenameLength + compressedSize > offset
            ) { return null; }
            if (allowRelaxedLayout) {
                if (compressedSize === UINT32_MAX || localOffset === UINT32_MAX || localOffset < localEnd) { return null; }
                if (extraLength > 0) {
                    let extraCursor = filenameEnd;
                    const extraEnd = filenameEnd + extraLength;
                    while (extraCursor + 4 <= extraEnd) {
                        const headerId = bytes[extraCursor] | (bytes[extraCursor + 1] << 8);
                        const dataSize = bytes[extraCursor + 2] | (bytes[extraCursor + 3] << 8);
                        // Defer ZIP64, Info-ZIP Unicode Path aliases, and WinZip AES to zip.js.
                        if (headerId === 0x0001 || headerId === 0x7075 || headerId === 0x9901 || extraCursor + 4 + dataSize > extraEnd) {
                            return null;
                        }
                        extraCursor += 4 + dataSize;
                    }
                    if (extraCursor !== extraEnd) { return null; }
                }
                if (isDirectory) {
                    if (compressionMethod !== 0 || compressedSize !== 0 || uncompressedSize !== 0) { return null; }
                    let dirName = '';
                    for (let i = 0; i < filenameLength; ++i) {
                        const value = bytes[filenameStart + i];
                        if (value < 0x20 || value > 0x7e) { return null; }
                        dirName += String.fromCharCode(value);
                    }
                    seenDirectories ??= new Set();
                    if (seenDirectories.has(dirName) && duplicateDirectory === null) { duplicateDirectory = dirName; }
                    seenDirectories.add(dirName);
                    position = recordEnd;
                    localEnd = localOffset + LOCAL_HEADER_BYTES + filenameLength;
                    continue;
                }
            } else if (extraLength !== 0 || isDirectory || localOffset !== localEnd) {
                return null;
            }
            if (filenameLength > filenameBytes.byteLength - filenamePosition) { return null; }
            if (fileMap === null) {
                for (let i = 0; i < filenameLength; ++i) {
                    const value = bytes[filenameStart + i]
                    if (value < 0x20 || value > 0x7e) { return null; }
                    filenameBytes[filenamePosition + i] = value
                }
                const rawFilename = filenameBytes.subarray(filenamePosition, filenamePosition + filenameLength)
                entries.push({
                    filename: '',
                    rawFilename,
                    offset: localOffset,
                    compressedSize,
                    uncompressedSize,
                    compressionMethod,
                    signature,
                    encrypted: false,
                    directory: false,
                })
            } else {
                let hash = (2166136261 ^ filenameLength) | 0
                for (let src = filenameStart, dst = filenamePosition; src < filenameEnd; ++src, ++dst) {
                    const value = bytes[src]
                    if (((value - 0x20) >>> 0) > 0x5e) { return null }
                    filenameBytes[dst] = value
                    hash = Math.imul(hash ^ value, 16777619)
                }
                if (indexMetadata !== null && indexHashSlots !== null) {
                    const base = fileRow * 6
                    indexMetadata[base] = localOffset
                    indexMetadata[base + 1] = compressedSize
                    indexMetadata[base + 2] = uncompressedSize
                    indexMetadata[base + 3] = compressionMethod
                    indexMetadata[base + 4] = signature
                    indexMetadata[base + 5] = filenamePosition
                    const tag = indexHashTagged ? ((hash & 0xfff00000) >>> 0) : 0
                    let slot = hash & indexHashMask
                    for (;;) {
                        const stored = indexHashSlots[slot]
                        if (stored === 0) {
                            indexHashSlots[slot] = (tag | (fileRow + 1)) >>> 0
                            break
                        }
                        if (!indexHashTagged || ((stored & 0xfff00000) >>> 0) === tag) {
                            const prev = (indexHashTagged ? (stored & 0x000fffff) : stored) - 1
                            const prevStart = indexMetadata[prev * 6 + 5]
                            const prevEnd = indexMetadata[(prev + 1) * 6 + 5]
                            if (prevEnd - prevStart === filenameLength) {
                                let equal = true
                                for (let i = 0; i < filenameLength; ++i) {
                                    if (filenameBytes[prevStart + i] !== filenameBytes[filenamePosition + i]) {
                                        equal = false
                                        break
                                    }
                                }
                                if (equal) {
                                    fileMap.recordStreamingDuplicate(filenamePosition, filenamePosition + filenameLength)
                                    break
                                }
                            }
                        }
                        slot = (slot + 1) & indexHashMask
                    }
                } else {
                    fileMap.addDirectoryMetadataIndexed(fileRow, filenamePosition, filenameLength, hash, localOffset, compressedSize, uncompressedSize, compressionMethod, signature)
                }
            }
            ++fileRow
            position = recordEnd;
            localEnd = localOffset + LOCAL_HEADER_BYTES + filenameLength + compressedSize;
            filenamePosition += filenameLength
        }
    }
    /* eslint-enable @stylistic/semi */
    if (position !== length || (allowRelaxedLayout ? localEnd > offset : localEnd !== offset)) { return null; }
    if (fileMap !== null) {
        if (allowRelaxedLayout) {
            fileMap.trimDirectoryBeforeFinish(fileRow, filenamePosition);
        }
        duplicateFilename = fileMap.finishDirectory() ?? duplicateDirectory;
        if (duplicateFilename === null && seenDirectories !== null) {
            for (const dirName of seenDirectories) {
                if (fileMap.has(dirName)) {
                    duplicateFilename = dirName;
                    break;
                }
            }
        }
    } else {
        const decodeFilename = createDenseZipFilenameDecoder(filenameBytes);
        for (const entry of entries) {
            const start = entry.rawFilename.byteOffset;
            entry.filename = decodeFilename(start, start + entry.rawFilename.length);
        }
    }
    if (duplicateFilename !== null) { throw new Error(`Duplicate archive filename: '${duplicateFilename}'`); }
    return fileMap ?? entries;
}
