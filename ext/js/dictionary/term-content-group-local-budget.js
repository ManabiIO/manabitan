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

/** @typedef {import('./dictionary-database.js').ArtifactTermContentChunk} ContentChunk */
/** @typedef {import('./dictionary-database.js').ArtifactTermContentDedupPlan} ContentPlan */
/** @typedef {{generation: number, version: number, potentialDuplicateBytes: number, hash1s: Uint32Array, hash2s: Uint32Array, signatures: Uint32Array}} GroupReservation */
/** @typedef {{hash1s: Uint32Array, hash2s: Uint32Array, signatures: Uint32Array, offsets: Float64Array, lengths: Uint32Array, dictNames: string|string[]}} DeferredContentPage */

export const GROUP_LOCAL_MAX_POTENTIAL_DUPLICATE_BYTES = 1024 * 1024;

export const GROUP_LOCAL_BLOOM_BYTES = 2 * 1024 * 1024;

export const GROUP_LOCAL_MAX_DEFERRED_COLUMN_BYTES = 16 * 1024 * 1024;

const DEFERRED_COLUMN_BYTES_PER_VALUE = 32;
const BLOOM_BIT_MASK = GROUP_LOCAL_BLOOM_BYTES * 8 - 1;

/**
 * A conservative cross-group reuse budget. Bloom membership may overestimate
 * duplication; it never authorizes equality or omits a prior published value.
 * Pages retain only copied hashes/signatures and private published references.
 * The column cap bounds the typed arrays retained during global-index seeding;
 * codec-name references and other import allocations are not an RSS bound.
 */
export class TermContentGroupLocalBudget {
    /**
     * @param {number} [maxPotentialDuplicateBytes]
     * @param {number} [maxDeferredColumnBytes]
     * @throws {RangeError} If either prospective byte budget is invalid.
     */
    constructor(
        maxPotentialDuplicateBytes = GROUP_LOCAL_MAX_POTENTIAL_DUPLICATE_BYTES,
        maxDeferredColumnBytes = GROUP_LOCAL_MAX_DEFERRED_COLUMN_BYTES,
    ) {
        if (!Number.isSafeInteger(maxPotentialDuplicateBytes) || maxPotentialDuplicateBytes < 0) {
            throw new RangeError('Invalid group-local duplicate byte budget');
        }
        /** @type {number} */
        this._maxPotentialDuplicateBytes = maxPotentialDuplicateBytes;
        if (!Number.isSafeInteger(maxDeferredColumnBytes) || maxDeferredColumnBytes < 0) {
            throw new RangeError('Invalid group-local deferred column byte budget');
        }
        /** @type {number} */
        this._maxDeferredColumnBytes = maxDeferredColumnBytes;
        /** @type {number} */
        this._deferredColumnBytes = 0;
        /** @type {number} */
        this._generation = 0;
        /** @type {number} */
        this._version = 0;
        /** @type {boolean} */
        this._global = false;
        /** @type {Error|null} */
        this._failure = null;
        /** @type {'unsupported'|'budget'|'metadata-budget'|null} */
        this._lastRejectionReason = null;
        /** @type {Uint32Array|null} */
        this._bloom = null;
        /** @type {number} */
        this._potentialDuplicateBytes = 0;
        /** @type {DeferredContentPage[]} */
        this._pages = [];
    }

    /** @returns {boolean} */
    get active() { return !this._global; }

    /** @returns {number} */
    get potentialDuplicateBytes() { return this._potentialDuplicateBytes; }

    /** @returns {number} Retained typed-column bytes, excluding codec references. */
    get deferredColumnBytes() { return this._deferredColumnBytes; }

    /** @returns {'unsupported'|'budget'|'metadata-budget'|null} */
    get lastRejectionReason() { return this._lastRejectionReason; }

    /** @returns {DeferredContentPage[]} */
    get pages() { return this._pages; }

    /** Clears the complete import generation, including aborted reservations. */
    reset() {
        ++this._generation;
        this._version = 0;
        this._global = false;
        this._failure = null;
        this._lastRejectionReason = null;
        this._bloom = null;
        this._potentialDuplicateBytes = 0;
        this._deferredColumnBytes = 0;
        this._pages = [];
    }

    /** @throws {Error} If an earlier deferred publication failed. */
    throwIfFailed() {
        if (this._failure !== null) { throw this._failure; }
    }

    /**
     * Makes a prospective decision without claiming source ownership, changing
     * the native resolution plan, adding Bloom bits, or publishing a page.
     * Every possible prior match is charged its complete uncompressed length.
     * @param {ContentChunk} chunk
     * @param {Uint32Array} sourceLengths
     * @returns {GroupReservation|null}
     */
    prepare(chunk, sourceLengths) {
        this.throwIfFailed();
        this._lastRejectionReason = null;
        if (!this.active) { return null; }
        const plan = chunk.contentDedupPlan;
        if (
            plan === null || typeof plan === 'undefined' ||
            typeof plan.uniqueCount !== 'number' ||
            !(plan.uniqueRowIndexes instanceof Uint32Array) ||
            !(plan.uniqueSignatures instanceof Uint32Array) ||
            plan.uniqueSignatures.length !== plan.uniqueCount * 3 ||
            !(chunk.contentMetaList instanceof Uint32Array) ||
            sourceLengths.length !== plan.uniqueCount
        ) {
            this._lastRejectionReason = 'unsupported';
            return null;
        }
        const count = plan.uniqueCount;
        if (count * DEFERRED_COLUMN_BYTES_PER_VALUE > this._maxDeferredColumnBytes - this._deferredColumnBytes) {
            this._lastRejectionReason = 'metadata-budget';
            return null;
        }
        const columns = new Uint32Array(count * 5);
        const hash1s = columns.subarray(0, count);
        const hash2s = columns.subarray(count, count * 2);
        const signatures = columns.subarray(count * 2);
        signatures.set(plan.uniqueSignatures);
        let potentialDuplicateBytes = 0;
        const available = this._maxPotentialDuplicateBytes - this._potentialDuplicateBytes;
        for (let i = 0; i < count; ++i) {
            const metadataIndex = (chunk.contentMetaByUniqueIndex === true ? i : plan.uniqueRowIndexes[i]) * 4;
            const hash1 = chunk.contentMetaList[metadataIndex + 2];
            const hash2 = chunk.contentMetaList[metadataIndex + 3];
            hash1s[i] = hash1;
            hash2s[i] = hash2;
            if (this._contains(hash1, hash2)) {
                // A normal Number accumulator must not wrap on large groups.
                const length = sourceLengths[i];
                if (length > available - potentialDuplicateBytes) {
                    this._lastRejectionReason = 'budget';
                    return null;
                }
                potentialDuplicateBytes += length;
            }
        }
        return {generation: this._generation, version: this._version, potentialDuplicateBytes, hash1s, hash2s, signatures};
    }

    /**
     * Commits only after the ordinary content and record writes both succeed.
     * Copy the published references so later caller plan reuse cannot alter
     * the deferred index; the parser source is never retained.
     * @param {GroupReservation} reservation
     * @param {ContentPlan} plan
     * @returns {number} Deferred column bytes, excluding the fixed Bloom filter.
     * @throws {Error} If the reservation is stale or publication is incomplete.
     */
    publish(reservation, plan) {
        this.throwIfFailed();
        const count = reservation.hash1s.length;
        const columnBytes = count * DEFERRED_COLUMN_BYTES_PER_VALUE;
        if (
            this._global || reservation.generation !== this._generation || reservation.version !== this._version ||
            !Number.isSafeInteger(reservation.potentialDuplicateBytes) || reservation.potentialDuplicateBytes < 0 ||
            reservation.potentialDuplicateBytes > this._maxPotentialDuplicateBytes - this._potentialDuplicateBytes ||
            columnBytes > this._maxDeferredColumnBytes - this._deferredColumnBytes ||
            plan.resolvedOffsets.length !== count || plan.resolvedLengths.length !== count ||
            plan.resolvedFlags.length !== count
        ) { throw new Error('Group-local reservation no longer belongs to the active import'); }
        const dictNames = typeof plan.resolvedUniformDictName === 'string' ?
            plan.resolvedUniformDictName :
            plan.resolvedDictNames?.slice();
        if (
            typeof dictNames !== 'string' &&
            (!Array.isArray(dictNames) || dictNames.length !== count || dictNames.some((value) => typeof value !== 'string'))
        ) { throw new Error('Group-local publication has no complete content codecs'); }
        const offsets = new Float64Array(plan.resolvedOffsets);
        const lengths = new Uint32Array(plan.resolvedLengths);
        for (let i = 0; i < count; ++i) {
            if (
                plan.resolvedFlags[i] !== 1 ||
                !Number.isSafeInteger(offsets[i]) || offsets[i] < 0 ||
                lengths[i] === 0xffffffff
            ) { throw new Error('Group-local publication has an unresolved content reference'); }
        }
        const bloom = this._bloom ?? new Uint32Array(GROUP_LOCAL_BLOOM_BYTES / 4);
        for (let i = 0; i < count; ++i) {
            const hash1 = reservation.hash1s[i];
            const hash2 = reservation.hash2s[i];
            const a = hash1 & BLOOM_BIT_MASK;
            const b = hash2 & BLOOM_BIT_MASK;
            const c = (hash1 + hash2) & BLOOM_BIT_MASK;
            bloom[a >>> 5] |= 1 << (a & 31);
            bloom[b >>> 5] |= 1 << (b & 31);
            bloom[c >>> 5] |= 1 << (c & 31);
        }
        this._bloom = bloom;
        this._potentialDuplicateBytes += reservation.potentialDuplicateBytes;
        this._deferredColumnBytes += columnBytes;
        ++this._version;
        this._pages.push({
            hash1s: reservation.hash1s,
            hash2s: reservation.hash2s,
            signatures: reservation.signatures,
            offsets,
            lengths,
            dictNames,
        });
        return columnBytes;
    }

    /** Called only after every deferred page was published into the exact index. */
    finishGlobalFallback() {
        this._global = true;
        this._deferredColumnBytes = 0;
        this._pages = [];
        this._bloom = null;
    }

    /**
     * A partial index must not be used after a failed seed operation.
     * The ordinary abort/cache-clear lifecycle releases the retained journal.
     * @param {Error} error
     */
    failGlobalFallback(error) {
        this._global = true;
        this._failure = error;
    }

    /**
     * @param {number} hash1
     * @param {number} hash2
     * @returns {boolean}
     */
    _contains(hash1, hash2) {
        const bloom = this._bloom;
        if (bloom === null) { return false; }
        const a = hash1 & BLOOM_BIT_MASK;
        const b = hash2 & BLOOM_BIT_MASK;
        const c = (hash1 + hash2) & BLOOM_BIT_MASK;
        return (
            (bloom[a >>> 5] & (1 << (a & 31))) !== 0 &&
            (bloom[b >>> 5] & (1 << (b & 31))) !== 0 &&
            (bloom[c >>> 5] & (1 << (c & 31))) !== 0
        );
    }
}
