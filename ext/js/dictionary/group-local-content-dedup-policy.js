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

import {acquireNativeBloomAccelerator} from './term-lookup-native-validation.js';

export const GROUP_LOCAL_CONTENT_DEDUP_LIMITS = Object.freeze({
    bloomBits: 1 << 25,
    duplicateMaxBytes: 2 * 1024 * 1024,
    duplicateRatioDenominator: 50,
    journalMaxEntries: 2 * 1024 * 1024,
    journalMaxBytes: 44 * 1024 * 1024,
    journalMaxGroups: 512,
});

/**
 * @typedef {object} PreparedGroup
 * @property {GroupLocalContentDedupPolicy} owner
 * @property {number} version
 * @property {Uint32Array} hash1s
 * @property {Uint32Array} hash2s
 * @property {Uint32Array} lengths
 * @property {Uint32Array} bloomLengths
 * @property {number} rawBytes
 * @property {number} possibleDuplicateBytes
 * @property {boolean} [insertedInPrepare]
 */
/**
 * @typedef {object} JournalGroup
 * @property {Uint32Array} hash1s
 * @property {Uint32Array} hash2s
 * @property {Uint32Array} lengths
 * @property {Float64Array} offsets
 * @property {string|string[]} dictNames
 */
/** @typedef {(hash1: number, hash2: number, offset: number, length: number, dictName: string) => void} SeedEntry */
/** @type {WeakMap<object, PreparedGroup>} */
const preparedGroups = new WeakMap();
/** @type {Uint32Array|null} */
let pooledBloomWords = null;

/**
 * @param {number} wordCount
 * @returns {Uint32Array}
 */
function acquireBloomWords(wordCount) {
    if (pooledBloomWords !== null && pooledBloomWords.length === wordCount) {
        const reused = pooledBloomWords;
        pooledBloomWords = null;
        reused.fill(0);
        return reused;
    }
    return new Uint32Array(wordCount);
}

/**
 * @param {Uint32Array|null} words
 */
function releaseBloomWords(words) {
    if (words !== null && words.length >= 1024 && pooledBloomWords === null) {
        pooledBloomWords = words;
    }
}

/**
 * Bounds omitted cross-group duplicates using a conservative Bloom filter.
 * If stored raw bytes are S and possible duplicate bytes are D, 51D <= S
 * implies D <= 2% of (S-D), a lower bound on globally unique raw bytes.
 * False positives only cause an earlier return to ordinary exact dedup.
 * Compression can change packing, so this is a raw-byte bound, not a bound
 * on the final compressed files. No journal retains source content slabs.
 */
export class GroupLocalContentDedupPolicy {
    /**
     * @param {Partial<Record<keyof typeof GROUP_LOCAL_CONTENT_DEDUP_LIMITS, number>>} [limits]
     * @param {{fuseInsertOnPrepare?: boolean}} [options]
     * @throws {RangeError} If the supplied internal test limits are invalid.
     */
    constructor(limits = {}, options = {}) {
        /** @type {Record<keyof typeof GROUP_LOCAL_CONTENT_DEDUP_LIMITS, number>} */
        this._limits = {...GROUP_LOCAL_CONTENT_DEDUP_LIMITS, ...limits};
        for (const value of Object.values(this._limits)) {
            if (!Number.isSafeInteger(value) || value <= 0) { throw new RangeError('Invalid group-local dedup limit'); }
        }
        const bits = this._limits.bloomBits;
        if (bits < 32 || bits > (1 << 26) || (bits & (bits - 1)) !== 0) {
            throw new RangeError('Invalid group-local Bloom size');
        }
        /** @type {Uint32Array|null} */
        this._words = null;
        /** @type {import('./term-lookup-native-validation.js').NativeBloomAccelerator|null} */
        this._bloomAccelerator = null;
        /** @type {boolean} */
        this._bloomActive = false;
        /** @type {boolean} */
        this._fuseInsertOnPrepare = options.fuseInsertOnPrepare === true;
        /** @type {JournalGroup[]} */
        this._groups = [];
        /** @type {number} */
        this._entries = 0;
        /** @type {number} */
        this._journalBytes = 0;
        /** @type {number} */
        this._rawBytes = 0;
        /** @type {number} */
        this._possibleDuplicateBytes = 0;
        /** @type {number} */
        this._version = 0;
        /** @type {boolean} */
        this._global = false;
        /** @type {boolean} */
        this._discarded = false;
        /** @type {number} */
        this._seedGroup = 0;
        /** @type {number} */
        this._seedEntry = 0;
        /** @type {string|null} */
        this._lastRejection = null;
    }

    /**
     * Copies only compact metadata into an opaque reservation. Membership and
     * accumulated budgets remain unchanged until both persistence arms finish.
     * @param {Uint32Array} metadata
     * @param {Uint32Array} canonicalRows
     * @param {Uint32Array} lengths
     * @param {boolean} compactMetadata
     * @returns {object|null}
     * @throws {RangeError} If canonical metadata or accumulated byte counts are invalid.
     */
    prepare(metadata, canonicalRows, lengths, compactMetadata) {
        this._lastRejection = null;
        if (this._global || this._discarded) {
            this._lastRejection = 'global';
            return null;
        }
        const count = lengths.length;
        if (
            count <= 0 || canonicalRows.length !== count ||
            this._entries + count > this._limits.journalMaxEntries ||
            // Reserve room for an owned codec-name array if persistence returns
            // mixed codecs. Uniform groups retain only the 20-byte columns.
            this._journalBytes + count * 28 > this._limits.journalMaxBytes ||
            this._groups.length >= this._limits.journalMaxGroups
        ) {
            this._lastRejection = 'journal-limit';
            return null;
        }
        const hash1s = new Uint32Array(count);
        const hash2s = new Uint32Array(count);
        const ownedLengths = new Uint32Array(count);
        const words = this._words;
        const bloomAccelerator = this._bloomAccelerator;
        const wordCount = this._limits.bloomBits >>> 5;
        const metadataLength = metadata.length;
        if (compactMetadata && count * 4 > metadataLength) {
            throw new RangeError('Group-local canonical metadata is incomplete');
        }
        let rawBytes = 0;
        let possibleDuplicateBytes = 0;
        if (!this._bloomActive) {
            if (compactMetadata) {
                for (let index = 0, meta = 0; index < count; ++index, meta += 4) {
                    const length = lengths[index];
                    hash1s[index] = metadata[meta + 2];
                    hash2s[index] = metadata[meta + 3];
                    ownedLengths[index] = length;
                    rawBytes += length;
                }
            } else {
                for (let index = 0; index < count; ++index) {
                    const meta = canonicalRows[index] * 4;
                    if (meta + 3 >= metadataLength) { throw new RangeError('Group-local canonical metadata is incomplete'); }
                    const length = lengths[index];
                    hash1s[index] = metadata[meta + 2];
                    hash2s[index] = metadata[meta + 3];
                    ownedLengths[index] = length;
                    rawBytes += length;
                }
            }
        } else if (bloomAccelerator !== null) {
            if (compactMetadata) {
                for (let index = 0, meta = 0; index < count; ++index, meta += 4) {
                    hash1s[index] = metadata[meta + 2];
                    hash2s[index] = metadata[meta + 3];
                    ownedLengths[index] = lengths[index];
                }
            } else {
                for (let index = 0; index < count; ++index) {
                    const meta = canonicalRows[index] * 4;
                    if (meta + 3 >= metadataLength) { throw new RangeError('Group-local canonical metadata is incomplete'); }
                    hash1s[index] = metadata[meta + 2];
                    hash2s[index] = metadata[meta + 3];
                    ownedLengths[index] = lengths[index];
                }
            }
            ({rawBytes, possibleDuplicateBytes} = bloomAccelerator.probe(hash1s, hash2s, ownedLengths));
        } else if (words !== null && wordCount >= 2) {
            // 64-bit single-cache-line blocked Bloom filter (k=4) keeps probe
            // memory accesses inside one adjacent pair of 32-bit words.
            const pairMask = (wordCount - 1) & ~1;
            if (compactMetadata) {
                for (let index = 0, meta = 0; index < count; ++index, meta += 4) {
                    const hash1 = metadata[meta + 2];
                    const hash2 = metadata[meta + 3];
                    const length = lengths[index];
                    hash1s[index] = hash1;
                    hash2s[index] = hash2;
                    ownedLengths[index] = length;
                    rawBytes += length;
                    const first = hash1 ^ Math.imul(length, 0x9e3779b1);
                    const second = hash2 ^ Math.imul(length, 0x85ebca6b);
                    const wordIndex = (first >>> 5) & pairMask;
                    const mask0 = (1 << (first & 31)) | (1 << (second & 31));
                    if ((words[wordIndex] & mask0) === mask0) {
                        const mask1 = (1 << ((second >>> 5) & 31)) | (1 << ((second >>> 10) & 31));
                        if ((words[wordIndex + 1] & mask1) === mask1) {
                            possibleDuplicateBytes += length;
                        }
                    }
                }
            } else {
                for (let index = 0; index < count; ++index) {
                    const meta = canonicalRows[index] * 4;
                    if (meta + 3 >= metadataLength) { throw new RangeError('Group-local canonical metadata is incomplete'); }
                    const hash1 = metadata[meta + 2];
                    const hash2 = metadata[meta + 3];
                    const length = lengths[index];
                    hash1s[index] = hash1;
                    hash2s[index] = hash2;
                    ownedLengths[index] = length;
                    rawBytes += length;
                    const first = hash1 ^ Math.imul(length, 0x9e3779b1);
                    const second = hash2 ^ Math.imul(length, 0x85ebca6b);
                    const wordIndex = (first >>> 5) & pairMask;
                    const mask0 = (1 << (first & 31)) | (1 << (second & 31));
                    if ((words[wordIndex] & mask0) === mask0) {
                        const mask1 = (1 << ((second >>> 5) & 31)) | (1 << ((second >>> 10) & 31));
                        if ((words[wordIndex + 1] & mask1) === mask1) {
                            possibleDuplicateBytes += length;
                        }
                    }
                }
            }
        } else if (words !== null) {
            const word = words[0];
            for (let index = 0; index < count; ++index) {
                const meta = (compactMetadata ? index : canonicalRows[index]) * 4;
                if (meta + 3 >= metadataLength) { throw new RangeError('Group-local canonical metadata is incomplete'); }
                const hash1 = metadata[meta + 2];
                const hash2 = metadata[meta + 3];
                const length = lengths[index];
                hash1s[index] = hash1;
                hash2s[index] = hash2;
                ownedLengths[index] = length;
                rawBytes += length;
                const first = hash1 ^ Math.imul(length, 0x9e3779b1);
                const step = (hash2 ^ Math.imul(length, 0x85ebca6b)) | 1;
                const mask = (1 << (first & 31)) | (1 << ((first + step) & 31)) | (1 << ((first + (step << 1)) & 31));
                if ((word & mask) === mask) {
                    possibleDuplicateBytes += length;
                }
            }
        }
        const nextRawBytes = this._rawBytes + rawBytes;
        const nextPossibleBytes = this._possibleDuplicateBytes + possibleDuplicateBytes;
        if (!Number.isSafeInteger(nextRawBytes) || !Number.isSafeInteger(nextPossibleBytes)) {
            throw new RangeError('Group-local raw-byte total is too large');
        }
        if (
            nextPossibleBytes > this._limits.duplicateMaxBytes ||
            nextPossibleBytes > Math.floor(nextRawBytes / (this._limits.duplicateRatioDenominator + 1))
        ) {
            this._lastRejection = 'duplicate-limit';
            return null;
        }
        const token = Object.freeze({});
        preparedGroups.set(token, {owner: this, version: this._version, hash1s, hash2s, lengths: ownedLengths, bloomLengths: ownedLengths, rawBytes, possibleDuplicateBytes});
        return token;
    }

    /**
     * Admits privately owned worker-packed unique hash and length columns
     * without scatter-reading row metadata or reallocating the columns.
     * Callers must transfer ownership of these typed arrays and never mutate them.
     * @param {Uint32Array} hash1s
     * @param {Uint32Array} hash2s
     * @param {Uint32Array} lengths
     * @param {Uint32Array|null} [rawLengths=null]
     * @returns {object|null}
     * @throws {RangeError} If columns or accumulated byte counts are invalid.
     */
    preparePrepacked(hash1s, hash2s, lengths, rawLengths = null) {
        this._lastRejection = null;
        if (this._global || this._discarded) {
            this._lastRejection = 'global';
            return null;
        }
        const count = lengths.length;
        if (
            count <= 0 || hash1s.length !== count || hash2s.length !== count ||
            (rawLengths !== null && rawLengths.length !== count) ||
            this._entries + count > this._limits.journalMaxEntries ||
            this._journalBytes + count * 28 > this._limits.journalMaxBytes ||
            this._groups.length >= this._limits.journalMaxGroups
        ) {
            this._lastRejection = 'journal-limit';
            return null;
        }
        const bloomLengths = rawLengths ?? lengths;
        let rawBytes = 0;
        let possibleDuplicateBytes = 0;
        let insertedInPrepare = false;
        const wordCount = this._limits.bloomBits >>> 5;
        if (!this._bloomActive) {
            for (let index = 0; index < count; ++index) {
                rawBytes += bloomLengths[index];
            }
        } else if (this._bloomAccelerator !== null) {
            ({rawBytes, possibleDuplicateBytes} = this._bloomAccelerator.probe(hash1s, hash2s, bloomLengths));
        } else if (this._words !== null && wordCount >= 2 && this._fuseInsertOnPrepare) {
            const words = this._words;
            const pairMask = (wordCount - 1) & ~1;
            for (let index = 0; index < count; ++index) {
                const length = bloomLengths[index];
                rawBytes += length;
                const first = hash1s[index] ^ Math.imul(length, 0x9e3779b1);
                const second = hash2s[index] ^ Math.imul(length, 0x85ebca6b);
                const wordIndex = (first >>> 5) & pairMask;
                const mask0 = (1 << (first & 31)) | (1 << (second & 31));
                const mask1 = (1 << ((second >>> 5) & 31)) | (1 << ((second >>> 10) & 31));
                const w0 = words[wordIndex];
                const w1 = words[wordIndex + 1];
                if ((w0 & mask0) === mask0 && (w1 & mask1) === mask1) {
                    possibleDuplicateBytes += length;
                } else {
                    words[wordIndex] = w0 | mask0;
                    words[wordIndex + 1] = w1 | mask1;
                }
            }
            insertedInPrepare = true;
        } else if (this._words !== null && wordCount >= 2) {
            const words = this._words;
            const pairMask = (wordCount - 1) & ~1;
            for (let index = 0; index < count; ++index) {
                const length = bloomLengths[index];
                rawBytes += length;
                const first = hash1s[index] ^ Math.imul(length, 0x9e3779b1);
                const second = hash2s[index] ^ Math.imul(length, 0x85ebca6b);
                const wordIndex = (first >>> 5) & pairMask;
                const mask0 = (1 << (first & 31)) | (1 << (second & 31));
                if ((words[wordIndex] & mask0) === mask0) {
                    const mask1 = (1 << ((second >>> 5) & 31)) | (1 << ((second >>> 10) & 31));
                    if ((words[wordIndex + 1] & mask1) === mask1) {
                        possibleDuplicateBytes += length;
                    }
                }
            }
        } else if (this._words !== null) {
            const word = this._words[0];
            for (let index = 0; index < count; ++index) {
                const length = bloomLengths[index];
                rawBytes += length;
                const first = hash1s[index] ^ Math.imul(length, 0x9e3779b1);
                const step = (hash2s[index] ^ Math.imul(length, 0x85ebca6b)) | 1;
                const mask = (1 << (first & 31)) | (1 << ((first + step) & 31)) | (1 << ((first + (step << 1)) & 31));
                if ((word & mask) === mask) {
                    possibleDuplicateBytes += length;
                }
            }
        }
        const nextRawBytes = this._rawBytes + rawBytes;
        const nextPossibleBytes = this._possibleDuplicateBytes + possibleDuplicateBytes;
        if (!Number.isSafeInteger(nextRawBytes) || !Number.isSafeInteger(nextPossibleBytes)) {
            throw new RangeError('Group-local raw-byte total is too large');
        }
        if (
            nextPossibleBytes > this._limits.duplicateMaxBytes ||
            nextPossibleBytes > Math.floor(nextRawBytes / (this._limits.duplicateRatioDenominator + 1))
        ) {
            this._lastRejection = 'duplicate-limit';
            return null;
        }
        const token = Object.freeze({});
        preparedGroups.set(token, {owner: this, version: this._version, hash1s, hash2s, lengths, bloomLengths, rawBytes, possibleDuplicateBytes, insertedInPrepare});
        return token;
    }

    /**
     * @param {object} token
     * @returns {{rawBytes: number, possibleDuplicateBytes: number}}
     */
    getPreparedMetrics(token) {
        const prepared = this._getPrepared(token);
        return {rawBytes: prepared.rawBytes, possibleDuplicateBytes: prepared.possibleDuplicateBytes};
    }

    /**
     * @param {object} token
     * @param {number[]|Float64Array} offsets
     * @param {number[]|Uint32Array} lengths
     * @param {string|string[]} dictNames
     * @param {{ownedValidatedOffsets?: boolean}} [options]
     * @throws {Error} If the reservation or persistence coordinates are invalid.
     */
    commit(token, offsets, lengths, dictNames, options = void 0) {
        const prepared = this._getPrepared(token);
        const count = prepared.lengths.length;
        const isArrayDictNames = Array.isArray(dictNames);
        if (offsets.length !== count || lengths.length !== count || (isArrayDictNames && dictNames.length !== count)) {
            throw new RangeError('Group-local journal persistence columns are incomplete');
        }
        if (!isArrayDictNames && typeof dictNames !== 'string') {
            throw new TypeError('Group-local journal codec is invalid');
        }
        const preparedLengths = prepared.lengths;
        const preparedBloomLengths = prepared.bloomLengths;
        const sameLengths = lengths === preparedLengths;
        let matchesBloomLengths = false;
        if (!sameLengths && preparedBloomLengths !== preparedLengths && count > 0) {
            if (lengths === preparedBloomLengths) {
                matchesBloomLengths = true;
            } else {
                let matchesPrepared = true;
                for (let index = 0; index < count; ++index) {
                    if (lengths[index] !== preparedLengths[index]) {
                        matchesPrepared = false;
                        break;
                    }
                }
                matchesBloomLengths = !matchesPrepared;
            }
        }
        const expectedLengths = matchesBloomLengths ? preparedBloomLengths : preparedLengths;
        const adoptOwnedValidatedOffsets = (
            options?.ownedValidatedOffsets === true &&
            offsets instanceof Float64Array &&
            offsets.buffer instanceof ArrayBuffer &&
            Reflect.get(offsets.buffer, 'resizable') !== true &&
            sameLengths &&
            !isArrayDictNames
        );
        const ownedOffsets = adoptOwnedValidatedOffsets ?
            offsets :
            (offsets instanceof Float64Array ? new Float64Array(offsets) : new Float64Array(count));
        if (adoptOwnedValidatedOffsets) {
            // Freshly created, validated Float64Array owned by this journal group.
        } else if (isArrayDictNames) {
            const copiedFromFloat64 = offsets instanceof Float64Array;
            for (let index = 0; index < count; ++index) {
                const offset = copiedFromFloat64 ? ownedOffsets[index] : offsets[index];
                if (offset < 0 || ((offset | 0) !== offset && !Number.isSafeInteger(offset)) || (!sameLengths && lengths[index] !== expectedLengths[index])) {
                    throw new RangeError('Group-local journal persistence coordinate is invalid');
                }
                if (typeof dictNames[index] !== 'string') {
                    throw new TypeError('Group-local journal codec is invalid');
                }
                if (!copiedFromFloat64) { ownedOffsets[index] = offset; }
            }
        } else if (sameLengths) {
            if (offsets instanceof Float64Array) {
                for (let index = 0; index < count; ++index) {
                    const offset = ownedOffsets[index];
                    if (offset < 0 || ((offset | 0) !== offset && !Number.isSafeInteger(offset))) {
                        throw new RangeError('Group-local journal persistence coordinate is invalid');
                    }
                }
            } else {
                for (let index = 0; index < count; ++index) {
                    const offset = offsets[index];
                    if (offset < 0 || ((offset | 0) !== offset && !Number.isSafeInteger(offset))) {
                        throw new RangeError('Group-local journal persistence coordinate is invalid');
                    }
                    ownedOffsets[index] = offset;
                }
            }
        } else {
            if (offsets instanceof Float64Array) {
                for (let index = 0; index < count; ++index) {
                    const offset = ownedOffsets[index];
                    if (offset < 0 || ((offset | 0) !== offset && !Number.isSafeInteger(offset)) || lengths[index] !== expectedLengths[index]) {
                        throw new RangeError('Group-local journal persistence coordinate is invalid');
                    }
                }
            } else {
                for (let index = 0; index < count; ++index) {
                    const offset = offsets[index];
                    if (offset < 0 || ((offset | 0) !== offset && !Number.isSafeInteger(offset)) || lengths[index] !== expectedLengths[index]) {
                        throw new RangeError('Group-local journal persistence coordinate is invalid');
                    }
                    ownedOffsets[index] = offset;
                }
            }
        }
        const group = {
            hash1s: prepared.hash1s,
            hash2s: prepared.hash2s,
            lengths: matchesBloomLengths ? preparedBloomLengths : preparedLengths,
            offsets: ownedOffsets,
            dictNames: isArrayDictNames ? [...dictNames] : dictNames,
        };
        const wordCount = this._limits.bloomBits >>> 5;
        const pHash1s = prepared.hash1s;
        const pHash2s = prepared.hash2s;
        const pBloomLengths = prepared.bloomLengths;
        // All allocations and external reads finish before membership changes.
        if (prepared.insertedInPrepare === true) {
            // Bits were already fused into the Bloom filter during preparePrepacked.
        } else if (wordCount >= 2) {
            if (!this._bloomActive && this._words === null && this._bloomAccelerator === null) {
                this._bloomAccelerator = acquireNativeBloomAccelerator(wordCount);
            }
            if (this._bloomAccelerator !== null) {
                try {
                    this._bloomAccelerator.insert(pHash1s, pHash2s, pBloomLengths);
                } catch (error) {
                    this._bloomAccelerator.release();
                    this._bloomAccelerator = null;
                    throw error;
                }
            } else {
                const words = this._words ?? acquireBloomWords(wordCount);
                const pairMask = (wordCount - 1) & ~1;
                for (let index = 0; index < count; ++index) {
                    const length = pBloomLengths[index];
                    const first = pHash1s[index] ^ Math.imul(length, 0x9e3779b1);
                    const second = pHash2s[index] ^ Math.imul(length, 0x85ebca6b);
                    const wordIndex = (first >>> 5) & pairMask;
                    words[wordIndex] |= (1 << (first & 31)) | (1 << (second & 31));
                    words[wordIndex + 1] |= (1 << ((second >>> 5) & 31)) | (1 << ((second >>> 10) & 31));
                }
                this._words = words;
            }
        } else {
            const words = this._words ?? new Uint32Array(wordCount);
            let word = words[0];
            for (let index = 0; index < count; ++index) {
                const length = pBloomLengths[index];
                const first = pHash1s[index] ^ Math.imul(length, 0x9e3779b1);
                const step = (pHash2s[index] ^ Math.imul(length, 0x85ebca6b)) | 1;
                word |= (1 << (first & 31)) | (1 << ((first + step) & 31)) | (1 << ((first + (step << 1)) & 31));
            }
            words[0] = word;
            this._words = words;
        }
        this._bloomActive = true;
        this._groups.push(group);
        this._entries += count;
        this._journalBytes += count * (isArrayDictNames ? 28 : 20);
        this._rawBytes += prepared.rawBytes;
        this._possibleDuplicateBytes += prepared.possibleDuplicateBytes;
        ++this._version;
        preparedGroups.delete(token);
    }

    /** @param {object} token */
    discardPrepared(token) {
        preparedGroups.delete(token);
    }

    /**
     * Permanently returns this import to global dedup. Resume a failed seed at
     * its first unfinished entry; a successful callback owns that entry.
     * @param {SeedEntry} seed
     */
    fallback(seed) {
        if (this._discarded) { return; }
        if (!this._global) {
            this._global = true;
            ++this._version;
        }
        for (; this._seedGroup < this._groups.length; ++this._seedGroup) {
            const group = this._groups[this._seedGroup];
            for (; this._seedEntry < group.lengths.length; ++this._seedEntry) {
                const index = this._seedEntry;
                seed(
                    group.hash1s[index],
                    group.hash2s[index],
                    group.offsets[index],
                    group.lengths[index],
                    Array.isArray(group.dictNames) ? group.dictNames[index] : group.dictNames,
                );
            }
            this._seedEntry = 0;
        }
        this._groups = [];
        releaseBloomWords(this._words);
        this._words = null;
        this._bloomAccelerator?.release();
        this._bloomAccelerator = null;
        this._bloomActive = false;
        this._entries = 0;
        this._journalBytes = 0;
        this._seedGroup = 0;
    }

    /** Invalidates outstanding reservations and drops all per-import history. */
    discard() {
        ++this._version;
        this._discarded = true;
        this._global = true;
        this._groups = [];
        releaseBloomWords(this._words);
        this._words = null;
        this._bloomAccelerator?.release();
        this._bloomAccelerator = null;
        this._bloomActive = false;
        this._entries = 0;
        this._journalBytes = 0;
        this._rawBytes = 0;
        this._possibleDuplicateBytes = 0;
    }

    /** @returns {{global: boolean, rawBytes: number, possibleDuplicateBytes: number, journalEntries: number, journalBytes: number, journalGroups: number, bloomBytes: number, lastRejection: string|null}} */
    getDiagnostics() {
        return {
            global: this._global,
            rawBytes: this._rawBytes,
            possibleDuplicateBytes: this._possibleDuplicateBytes,
            journalEntries: this._entries,
            journalBytes: this._journalBytes,
            journalGroups: this._groups.length,
            bloomBytes: this._bloomActive ? (this._limits.bloomBits >>> 3) : 0,
            lastRejection: this._lastRejection,
        };
    }

    /**
     * @param {object} token
     * @returns {PreparedGroup}
     * @throws {Error} If the reservation was discarded or belongs to another version.
     */
    _getPrepared(token) {
        const prepared = preparedGroups.get(token);
        if (typeof prepared === 'undefined' || prepared.owner !== this || prepared.version !== this._version || this._global || this._discarded) {
            throw new Error('Group-local dedup reservation is no longer current');
        }
        return prepared;
    }
}
