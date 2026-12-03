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

export const GROUP_LOCAL_CONTENT_DEDUP_LIMITS = Object.freeze({
    bloomBits: 1 << 24,
    duplicateMaxBytes: 2 * 1024 * 1024,
    duplicateRatioDenominator: 50,
    journalMaxEntries: 524288,
    journalMaxBytes: 10 * 1024 * 1024,
    journalMaxGroups: 512,
});

/**
 * @typedef {object} PreparedGroup
 * @property {GroupLocalContentDedupPolicy} owner
 * @property {number} version
 * @property {Uint32Array} hash1s
 * @property {Uint32Array} hash2s
 * @property {Uint32Array} lengths
 * @property {number} rawBytes
 * @property {number} possibleDuplicateBytes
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
     * @throws {RangeError} If the supplied internal test limits are invalid.
     */
    constructor(limits = {}) {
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
        const ownedLengths = new Uint32Array(lengths);
        let rawBytes = 0;
        let possibleDuplicateBytes = 0;
        for (let index = 0; index < count; ++index) {
            const meta = (compactMetadata ? index : canonicalRows[index]) * 4;
            if (meta + 3 >= metadata.length) { throw new RangeError('Group-local canonical metadata is incomplete'); }
            const hash1 = metadata[meta + 2];
            const hash2 = metadata[meta + 3];
            const length = ownedLengths[index];
            hash1s[index] = hash1;
            hash2s[index] = hash2;
            rawBytes += length;
            if (this._mightContain(hash1, hash2, length)) { possibleDuplicateBytes += length; }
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
        preparedGroups.set(token, {owner: this, version: this._version, hash1s, hash2s, lengths: ownedLengths, rawBytes, possibleDuplicateBytes});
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
     * @throws {Error} If the reservation or persistence coordinates are invalid.
     */
    commit(token, offsets, lengths, dictNames) {
        const prepared = this._getPrepared(token);
        const count = prepared.lengths.length;
        if (offsets.length !== count || lengths.length !== count || (Array.isArray(dictNames) && dictNames.length !== count)) {
            throw new RangeError('Group-local journal persistence columns are incomplete');
        }
        for (let index = 0; index < count; ++index) {
            if (!Number.isSafeInteger(offsets[index]) || offsets[index] < 0 || lengths[index] !== prepared.lengths[index]) {
                throw new RangeError('Group-local journal persistence coordinate is invalid');
            }
            if (typeof (Array.isArray(dictNames) ? dictNames[index] : dictNames) !== 'string') {
                throw new TypeError('Group-local journal codec is invalid');
            }
        }
        const group = {
            hash1s: prepared.hash1s,
            hash2s: prepared.hash2s,
            lengths: prepared.lengths,
            offsets: new Float64Array(offsets),
            dictNames: Array.isArray(dictNames) ? [...dictNames] : dictNames,
        };
        const groups = [...this._groups, group];
        const words = this._words ?? new Uint32Array(this._limits.bloomBits >>> 5);
        // All allocations and external reads finish before membership changes.
        for (let index = 0; index < count; ++index) {
            this._insert(words, prepared.hash1s[index], prepared.hash2s[index], prepared.lengths[index]);
        }
        this._groups = groups;
        this._words = words;
        this._entries += count;
        this._journalBytes += count * (Array.isArray(dictNames) ? 28 : 20);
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
        this._words = null;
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
        this._words = null;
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
            bloomBytes: this._words?.byteLength ?? 0,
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

    /**
     * @param {number} hash1
     * @param {number} hash2
     * @param {number} length
     * @returns {boolean}
     */
    _mightContain(hash1, hash2, length) {
        const words = this._words;
        if (words === null) { return false; }
        const mask = this._limits.bloomBits - 1;
        const first = hash1 ^ Math.imul(length, 0x9e3779b1);
        const step = (hash2 ^ Math.imul(length, 0x85ebca6b)) | 1;
        for (let probe = 0; probe < 3; ++probe) {
            const bit = (first + Math.imul(probe, step)) & mask;
            if ((words[bit >>> 5] & (1 << (bit & 31))) === 0) { return false; }
        }
        return true;
    }

    /**
     * @param {Uint32Array} words
     * @param {number} hash1
     * @param {number} hash2
     * @param {number} length
     */
    _insert(words, hash1, hash2, length) {
        const mask = this._limits.bloomBits - 1;
        const first = hash1 ^ Math.imul(length, 0x9e3779b1);
        const step = (hash2 ^ Math.imul(length, 0x85ebca6b)) | 1;
        for (let probe = 0; probe < 3; ++probe) {
            const bit = (first + Math.imul(probe, step)) & mask;
            words[bit >>> 5] |= 1 << (bit & 31);
        }
    }
}
