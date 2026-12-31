/*
 * Copyright (C) 2023-2026  Manabitan authors
 * Copyright (C) 2023-2025  Yomitan Authors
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

import {TermContentIntegrityError} from './term-content-opfs-store.js';

export const ZIP_COMPRESSION_METHOD_STORE = 0;

export const ZIP_COMPRESSION_METHOD_DEFLATE = 8;

/**
 * @typedef {object} ArtifactTermContentDedupPlan
 * @property {Uint8Array} resolvedFlags
 * @property {Float64Array} resolvedOffsets
 * @property {Uint32Array} resolvedLengths
 * @property {boolean} [resolutionDeferred] Empty resolution columns await first storage admission.
 * @property {string[]|null} resolvedDictNames
 * @property {string} [resolvedUniformDictName]
 * @property {Uint32Array|null} pendingEpochs Null together with pendingIndexes until generic deduplication needs scratch.
 * @property {Uint32Array|null} pendingIndexes
 * @property {Uint32Array} [uniqueRowIndexes]
 * @property {Uint32Array} [uniqueSignatures]
 * @property {number} nextEpoch
 * @property {number} [nextUnresolvedUniqueIndex]
 * @property {boolean|null} [persistedLookupRequired]
 * @property {number} [sourceRowCount]
 * @property {number} [uniqueCount]
 * @property {Uint32Array} [pendingSpanOffsetsScratch]
 * @property {Uint32Array} [pendingSpanLengthsScratch]
 */

/** @typedef {{version: 1, legacy?: true, regions: import('./term-content-storage-snapshots.js').ContentRootRegion[]}} OnlineContentRootManifest */

/**
 * @param {string|(string|null)[]} names
 * @param {number} count
 * @param {number} fillUntil
 * @returns {(string|null)[]}
 */
export function expandUniformContentDictNames(names, count, fillUntil) {
    if (Array.isArray(names)) { return names; }
    /** @type {(string|null)[]} */
    const values = new Array(count);
    if (fillUntil > 0) { values.fill(names, 0, fillUntil); }
    return values;
}

export class OnlineContentRepackNoGainError extends Error {
    /** */
    constructor() {
        super('Dictionary database allocation consumes content repack savings');
        /** @type {string} */
        this.name = 'OnlineContentRepackNoGainError';
    }
}

export class TermContentLookupReadError extends Error {
    /**
     * @param {'temporarilyUnavailable'|'corrupt'} status
     * @param {string} message
     * @param {{cause?: unknown}} [options]
     */
    constructor(status, message, options) {
        super(message, options);
        /** @type {string} */
        this.name = 'TermContentLookupReadError';
        /** @type {'temporarilyUnavailable'|'corrupt'} */
        this.status = status;
    }
}

/**
 * @param {ArtifactTermContentDedupPlan} plan
 * @param {'pendingSpanOffsetsScratch'|'pendingSpanLengthsScratch'} property
 * @param {number} count
 * @returns {Uint32Array}
 */
export function getOrCreateTermContentPlanScratch(plan, property, count) {
    const existing = plan[property];
    if (existing instanceof Uint32Array && existing.length >= count) {
        return existing;
    }
    const scratch = new Uint32Array(count);
    plan[property] = scratch;
    return scratch;
}

/**
 * @param {Uint32Array} values
 * @param {number} target
 * @returns {number}
 */
export function lowerBoundUint32(values, target) {
    let low = 0;
    let high = values.length;
    while (low < high) {
        const middle = low + ((high - low) >>> 1);
        if (values[middle] < target) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/**
 * @param {ArtifactTermContentDedupPlan} plan
 * @param {number} uniqueIndex
 * @returns {string}
 */
export function getResolvedTermContentPlanDictName(plan, uniqueIndex) {
    const names = plan.resolvedDictNames;
    if (Array.isArray(names)) {
        return names[uniqueIndex] ?? plan.resolvedUniformDictName ?? 'raw';
    }
    return typeof plan.resolvedUniformDictName === 'string' ? plan.resolvedUniformDictName : 'raw';
}

/**
 * Keeps the common single-codec import allocation-free and promotes to a
 * per-unique array only if a later block actually uses another codec.
 * @param {ArtifactTermContentDedupPlan} plan
 * @param {number} uniqueIndex
 * @param {string} value
 */
export function setResolvedTermContentPlanDictName(plan, uniqueIndex, value) {
    const names = plan.resolvedDictNames;
    if (Array.isArray(names)) {
        names[uniqueIndex] = value;
        return;
    }
    const uniform = plan.resolvedUniformDictName;
    if (typeof uniform !== 'string' || uniform === value) {
        plan.resolvedUniformDictName = value;
        return;
    }
    /** @type {string[]} */
    const promotedNames = new Array(plan.resolvedFlags.length).fill(uniform);
    promotedNames[uniqueIndex] = value;
    plan.resolvedDictNames = promotedNames;
}

/**
 * Returns a scalar for the common single-codec case and projects only names
 * when persisted content genuinely spans multiple codecs.
 * @param {ArtifactTermContentDedupPlan} plan
 * @param {Uint32Array} uniqueIndexList
 * @param {number} count
 * @returns {string|string[]}
 * @throws {Error} If a referenced unique row has not been published.
 */
export function resolveArtifactTermContentPlanDictNames(plan, uniqueIndexList, count) {
    if (!Array.isArray(plan.resolvedDictNames)) {
        return plan.resolvedUniformDictName ?? 'raw';
    }
    /** @type {string[]} */
    const result = new Array(count);
    for (let i = 0; i < count; ++i) {
        const uniqueIndex = uniqueIndexList[i];
        if (uniqueIndex >= plan.resolvedFlags.length || plan.resolvedFlags[uniqueIndex] !== 1) {
            throw new Error(`Artifact term content unique index ${uniqueIndex} was not published`);
        }
        result[i] = getResolvedTermContentPlanDictName(plan, uniqueIndex);
    }
    return result;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
export function estimateCachedTermEntryContentBytes(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) { return 0; }
    const content = /** @type {{definitionTags?: unknown, termTags?: unknown, rules?: unknown, glossaryJson?: unknown, glossaryJsonLength?: number}} */ (value);
    let stringCodeUnits = 0;
    for (const item of [content.definitionTags, content.termTags, content.rules]) {
        if (typeof item === 'string') { stringCodeUnits += item.length; }
    }
    // Parsed glossary objects generally occupy several times their JSON text.
    // A parsed entry can discard its original text, for example after image normalization.
    const glossaryCodeUnits = typeof content.glossaryJson === 'string' ? content.glossaryJson.length : (content.glossaryJsonLength ?? 0);
    return 128 + stringCodeUnits * 2 + glossaryCodeUnits * 4;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} compressionMethod
 * @param {number} uncompressedLength
 * @returns {Promise<Uint8Array>}
 */
export async function inflateZipMediaContent(bytes, compressionMethod, uncompressedLength) {
    switch (compressionMethod) {
        case ZIP_COMPRESSION_METHOD_STORE:
            return bytes;
        case ZIP_COMPRESSION_METHOD_DEFLATE: {
            if (typeof DecompressionStream === 'undefined') {
                throw new Error('DecompressionStream is unavailable for compressed media content');
            }
            if (!Number.isSafeInteger(uncompressedLength) || uncompressedLength < 0) {
                throw new RangeError(`Invalid compressed media output length: ${String(uncompressedLength)}`);
            }
            const blobBytes = /** @type {BlobPart} */ (bytes);
            const stream = new Blob([blobBytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
            const reader = stream.getReader();
            /** @type {Uint8Array[]} */
            const chunks = [];
            let totalLength = 0;
            try {
                while (true) {
                    const {done, value} = await reader.read();
                    if (done) { break; }
                    if (!(value instanceof Uint8Array)) {
                        throw new TypeError('Compressed media decompressor returned non-byte data');
                    }
                    if (value.byteLength > uncompressedLength - totalLength) {
                        throw new RangeError(
                            `Compressed media output exceeds declared length: expected ${uncompressedLength}`,
                        );
                    }
                    if (value.byteLength > 0) { chunks.push(value); }
                    totalLength += value.byteLength;
                }
            } catch (error) {
                void reader.cancel(error).catch(() => {});
                throw error;
            } finally {
                reader.releaseLock();
            }
            if (totalLength !== uncompressedLength) {
                throw new Error(`Compressed media length mismatch: expected ${uncompressedLength}, got ${totalLength}`);
            }
            if (chunks.length === 1) {
                return Uint8Array.from(chunks[0]);
            }
            const inflated = new Uint8Array(totalLength);
            let offset = 0;
            for (const chunk of chunks) {
                inflated.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return inflated;
        }
        default:
            throw new Error(`Unsupported zip media compression method: ${compressionMethod}`);
    }
}

/**
 * @param {string} value
 * @returns {[number, number]|null}
 */
export function parseContentHashHexPair(value) {
    if (value.length !== 16) { return null; }
    let hash1 = 0;
    let hash2 = 0;
    for (let i = 0; i < 16; ++i) {
        const code = value.charCodeAt(i);
        let nibble;
        if (code >= 0x30 && code <= 0x39) {
            nibble = code - 0x30;
        } else {
            const lower = code | 0x20;
            if (lower < 0x61 || lower > 0x66) { return null; }
            nibble = lower - 0x57;
        }
        if (i < 8) {
            hash1 = ((hash1 * 16) + nibble) >>> 0;
        } else {
            hash2 = ((hash2 * 16) + nibble) >>> 0;
        }
    }
    return [hash1, hash2];
}

/**
 * @param {Uint8Array[]} chunks
 * @param {number} targetBytes
 * @returns {{packedChunks: Uint8Array[], sourceChunkIndices: Uint32Array, sourceChunkLocalOffsets: Uint32Array}}
 */
export function packContentChunksIntoSlabs(chunks, targetBytes) {
    /** @type {Uint8Array[]} */
    const packedChunks = [];
    const sourceChunkIndices = new Uint32Array(chunks.length);
    const sourceChunkLocalOffsets = new Uint32Array(chunks.length);
    let startIndex = 0;
    while (startIndex < chunks.length) {
        let totalBytes = 0;
        let endIndex = startIndex;
        while (endIndex < chunks.length) {
            const nextBytes = chunks[endIndex].byteLength;
            if (totalBytes > 0 && (totalBytes + nextBytes) > targetBytes) {
                break;
            }
            totalBytes += nextBytes;
            ++endIndex;
        }
        if (totalBytes <= 0) {
            sourceChunkIndices[startIndex] = packedChunks.length;
            sourceChunkLocalOffsets[startIndex] = 0;
            packedChunks.push(chunks[startIndex]);
            ++startIndex;
            continue;
        }
        const packedIndex = packedChunks.length;
        const packed = new Uint8Array(totalBytes);
        let offset = 0;
        for (let i = startIndex; i < endIndex; ++i) {
            const chunk = chunks[i];
            sourceChunkIndices[i] = packedIndex;
            sourceChunkLocalOffsets[i] = offset;
            packed.set(chunk, offset);
            offset += chunk.byteLength;
        }
        packedChunks.push(packed);
        startIndex = endIndex;
    }
    return {packedChunks, sourceChunkIndices, sourceChunkLocalOffsets};
}

/**
 * @param {Uint8Array[]} chunks
 * @param {number} targetBytes
 * @param {number} fixedChunkBytes
 * @returns {{packedChunks: Uint8Array[], packedRowStarts: Uint32Array, packedRowCounts: Uint32Array}}
 */
export function packFixedSizeContentChunksIntoSlabs(chunks, targetBytes, fixedChunkBytes) {
    /** @type {Uint8Array[]} */
    const packedChunks = [];
    if (chunks.length === 0 || fixedChunkBytes <= 0) {
        return {
            packedChunks,
            packedRowStarts: new Uint32Array(0),
            packedRowCounts: new Uint32Array(0),
        };
    }
    const rowsPerPackedChunk = Math.max(1, Math.floor(targetBytes / fixedChunkBytes));
    const packedChunkCount = Math.ceil(chunks.length / rowsPerPackedChunk);
    const packedRowStarts = new Uint32Array(packedChunkCount);
    const packedRowCounts = new Uint32Array(packedChunkCount);
    for (let startIndex = 0, packedIndex = 0; startIndex < chunks.length; ++packedIndex) {
        const endIndex = Math.min(chunks.length, startIndex + rowsPerPackedChunk);
        const rowCount = endIndex - startIndex;
        const packed = new Uint8Array(rowCount * fixedChunkBytes);
        let offset = 0;
        for (let i = startIndex; i < endIndex; ++i) {
            packed.set(chunks[i], offset);
            offset += fixedChunkBytes;
        }
        packedChunks.push(packed);
        packedRowStarts[packedIndex] = startIndex;
        packedRowCounts[packedIndex] = rowCount;
        startIndex = endIndex;
    }
    return {packedChunks, packedRowStarts, packedRowCounts};
}

/**
 * Validates compact root metadata once, preserving safe large logical offsets.
 * @param {unknown} value
 * @param {number} epoch
 * @param {number} highWater
 * @returns {OnlineContentRootManifest}
 * @throws {TermContentIntegrityError} If the persisted directory is inconsistent.
 */
export function parseOnlineContentRootManifest(value, epoch, highWater) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Reflect.get(value, 'version') !== 1 ||
    !Number.isSafeInteger(epoch) || epoch < 0 || !Number.isSafeInteger(highWater) || highWater < 0) {
        throw new TermContentIntegrityError('Online content root metadata has an unsupported or invalid manifest version');
    }
    if (epoch === 0 && Reflect.get(value, 'legacy') === true) { return {version: 1, legacy: true, regions: []}; }
    const directory = /** @type {unknown} */ (Reflect.get(value, 'regions'));
    if (epoch === 0 || Reflect.get(value, 'legacy') === true || !Array.isArray(directory) || directory.length > 32768) {
        throw new TermContentIntegrityError('Online content root directory is missing or unsupported');
    }
    const regionIds = new Set();
    const layoutIds = new Set();
    let end = 0;
    const regions = directory.map((/** @type {unknown} */ entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { throw new TermContentIntegrityError('Online content region is invalid'); }
        const regionId = /** @type {unknown} */ (Reflect.get(entry, 'regionId'));
        const layoutId = /** @type {unknown} */ (Reflect.get(entry, 'layoutId'));
        const logicalStart = /** @type {unknown} */ (Reflect.get(entry, 'logicalStart'));
        const logicalLength = /** @type {unknown} */ (Reflect.get(entry, 'logicalLength'));
        if (typeof regionId !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(regionId) ||
        typeof layoutId !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(layoutId) || regionIds.has(regionId) || layoutIds.has(layoutId) ||
        typeof logicalStart !== 'number' || logicalStart !== end || typeof logicalLength !== 'number' ||
        !Number.isSafeInteger(logicalLength) || logicalLength <= 0 || logicalLength > 128 * 1024 * 1024 || end > Number.MAX_SAFE_INTEGER - logicalLength) {
            throw new TermContentIntegrityError('Online content root intervals are invalid');
        }
        regionIds.add(regionId);
        layoutIds.add(layoutId);
        end += logicalLength;
        return {regionId, layoutId, logicalStart, logicalLength};
    });
    if (end !== highWater) { throw new TermContentIntegrityError('Online content root does not reach its logical high-water'); }
    return {version: 1, regions};
}
