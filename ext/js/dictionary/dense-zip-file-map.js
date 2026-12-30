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

import {createDenseZipFilenameDecoder} from './dense-zip-filenames.js'

const METADATA_WORDS = 6
const EMPTY_UINT32 = new Uint32Array(0)
const SLOT_INDEX_MASK = 0x000fffff
const SLOT_TAG_MASK = 0xfff00000
const MAX_TAGGED_ROWS = SLOT_INDEX_MASK - 1

/**
 * Compact storage for a completely validated dense ZIP directory. Uses an
 * open-addressing hash table directly over the ASCII filename arena so
 * unaccessed media names never allocate JS strings or populate a Map.
 * Promotes lazily to a full Map only on mutation or generic Map iteration.
 * @implements {Iterable<[string, import('dictionary-importer').ImportFileEntry]>}
 */
export class DenseZipFileMap {
    /**
     * @param {number} count
     * @param {Uint8Array} filenames
     * @param {import('./dense-zip-directory.js').DenseZipEntryReader} getData
     */
    constructor(count, filenames, getData) {
        /** @type {Map<string, number|import('dictionary-importer').ImportFileEntry>} */
        this._entries = new Map()
        /** @type {Uint32Array} */
        this._metadata = new Uint32Array(count * METADATA_WORDS)
        /** @type {Uint8Array} */
        this._filenames = filenames
        /** @type {Uint32Array} */
        this._hashSlots = EMPTY_UINT32
        /** @type {number} */
        this._hashMask = 0
        /** @type {boolean} */
        this._hashTagged = false
        /** @type {boolean} */
        this._streamingIndexed = false
        /** @type {number} */
        this._firstDuplicateStart = 0
        /** @type {number} */
        this._firstDuplicateEnd = 0
        /** @type {Map<number, string>|null} */
        this._materializedKeys = null
        /** @type {boolean} */
        this._openedOutOfOrder = false
        /** @type {boolean} */
        this._promoted = false
        /** @type {boolean} */
        this._finished = false
        /** @type {number} */
        this._totalCount = count
        /** @type {number} */
        this._pendingEntryCount = count
        /** @type {boolean} */
        this._mutated = false
        /** @type {import('./dense-zip-directory.js').DenseZipEntryReader|null} */
        this._getData = getData
    }

    /**
     * Returns an owned transferable copy of the validated central-directory
     * tables when this catalog has not been mutated or cleared.
     * @returns {{count: number, metadata: Uint32Array<ArrayBuffer>, filenames: Uint8Array<ArrayBuffer>}|null}
     */
    exportCompactDirectory() {
        if (
            !this._finished || this._mutated ||
            this._totalCount <= 0 ||
            this._metadata.length !== this._totalCount * METADATA_WORDS
        ) {
            return null
        }
        // An opened entry can change without a Map mutation. Check only opened
        // rows in the lazy catalog. After promotion the Map itself is in row order.
        if (this._materializedKeys !== null) {
            for (const [row, key] of this._materializedKeys) {
                if (!this._matchesDirectoryRow(row, key, this._entries.get(key))) { return null }
            }
        } else if (this._promoted) {
            let row = 0
            for (const [key, entry] of this._entries) {
                if (typeof entry !== 'number' && !this._matchesDirectoryRow(row, key, entry)) { return null }
                ++row
            }
        }
        return {
            count: this._totalCount,
            metadata: new Uint32Array(this._metadata),
            filenames: new Uint8Array(this._filenames),
        }
    }

    /**
     * @param {number} row
     * @param {string} key
     * @param {import('dictionary-importer').ImportFileEntry|number|undefined} entry
     * @returns {boolean}
     */
    _matchesDirectoryRow(row, key, entry) {
        const base = row * METADATA_WORDS
        const metadata = this._metadata
        const start = metadata[base + 5]
        if (
            typeof entry !== 'object' || 'bytes' in entry || entry.filename !== key ||
            entry.directory !== false || entry.encrypted !== false || entry.getData !== this._getData ||
            entry.offset !== metadata[base] || entry.compressedSize !== metadata[base + 1] ||
            entry.uncompressedSize !== metadata[base + 2] || entry.compressionMethod !== metadata[base + 3] ||
            entry.signature !== metadata[base + 4] ||
            !(entry.rawFilename instanceof Uint8Array) || entry.rawFilename.length !== key.length
        ) { return false }
        for (let i = 0; i < key.length; ++i) {
            const code = key.charCodeAt(i)
            if (this._filenames[start + i] !== code || entry.rawFilename[i] !== code) { return false }
        }
        return true
    }

    /** @returns {number} */
    get size() {
        if (this._promoted) { return this._entries.size }
        return this._finished ? this._totalCount : this._entries.size
    }

    /**
     * Used only while the directory reader validates and fills this catalog.
     * Duplicate names are reported after all directory checks have completed.
     * @param {number} row
     * @param {number} filenameOffset
     * @param {number} offset
     * @param {number} compressedSize
     * @param {number} uncompressedSize
     * @param {0|8} compressionMethod
     * @param {number} signature
     */
    addDirectoryMetadata(row, filenameOffset, offset, compressedSize, uncompressedSize, compressionMethod, signature) {
        const base = row * METADATA_WORDS
        this._metadata[base] = offset
        this._metadata[base + 1] = compressedSize
        this._metadata[base + 2] = uncompressedSize
        this._metadata[base + 3] = compressionMethod
        this._metadata[base + 4] = signature
        this._metadata[base + 5] = filenameOffset
    }

    /**
     * Trims reserved directory capacity before `finishDirectory()` when a
     * compact archive contains empty directory headers or central extra fields.
     * @param {number} count
     * @param {number} filenameLength
     */
    trimDirectoryBeforeFinish(count, filenameLength) {
        if (count < this._totalCount) {
            this._metadata = this._metadata.subarray(0, count * METADATA_WORDS)
            this._totalCount = count
            this._pendingEntryCount = count
        }
        if (filenameLength < this._filenames.length) {
            this._filenames = this._filenames.subarray(0, filenameLength)
        }
    }

    /**
     * Allocates the flat open-addressing hash table upfront so the directory
     * reader can compute FNV-1a and detect duplicate names in the same pass
     * that validates and copies ASCII filenames.
     */
    beginDirectoryIndex() {
        const count = this._pendingEntryCount
        if (count <= 0) { return }
        let capacity = 16
        const target = count * 2
        while (capacity < target) { capacity <<= 1 }
        this._hashSlots = new Uint32Array(capacity)
        this._hashMask = capacity - 1
        this._hashTagged = count <= MAX_TAGGED_ROWS
        this._streamingIndexed = true
        this._firstDuplicateStart = 0
        this._firstDuplicateEnd = 0
    }

    /**
     * Exposes the active streaming open-addressing index buffers so the
     * directory reader can inline sequential row insertion without per-entry
     * method calls.
     * @returns {{metadata: Uint32Array, hashSlots: Uint32Array, hashMask: number, hashTagged: boolean}|null}
     */
    getStreamingIndexState() {
        if (!this._streamingIndexed) { return null }
        return {
            metadata: this._metadata,
            hashSlots: this._hashSlots,
            hashMask: this._hashMask,
            hashTagged: this._hashTagged,
        }
    }

    /**
     * Records the first duplicate filename span encountered during streaming
     * directory indexing. Reporting remains deferred to `finishDirectory()`.
     * @param {number} start
     * @param {number} end
     */
    recordStreamingDuplicate(start, end) {
        if (this._streamingIndexed && this._firstDuplicateEnd === 0) {
            this._firstDuplicateStart = start
            this._firstDuplicateEnd = end
        }
    }

    /**
     * Records a sequential directory entry and inserts its precomputed FNV-1a
     * hash directly into the open-addressing table. Defers duplicate reporting
     * to `finishDirectory()` so later malformed headers still return `null`.
     * @param {number} row
     * @param {number} filenameOffset
     * @param {number} filenameLength
     * @param {number} hash
     * @param {number} offset
     * @param {number} compressedSize
     * @param {number} uncompressedSize
     * @param {0|8} compressionMethod
     * @param {number} signature
     */
    addDirectoryMetadataIndexed(row, filenameOffset, filenameLength, hash, offset, compressedSize, uncompressedSize, compressionMethod, signature) {
        const metadata = this._metadata
        const base = row * METADATA_WORDS
        metadata[base] = offset
        metadata[base + 1] = compressedSize
        metadata[base + 2] = uncompressedSize
        metadata[base + 3] = compressionMethod
        metadata[base + 4] = signature
        metadata[base + 5] = filenameOffset
        const slots = this._hashSlots
        const mask = this._hashMask
        const tagged = this._hashTagged
        const tag = tagged ? ((hash & SLOT_TAG_MASK) >>> 0) : 0
        const filenames = this._filenames
        let slot = hash & mask
        for (;;) {
            const stored = slots[slot]
            if (stored === 0) {
                slots[slot] = (tag | (row + 1)) >>> 0
                return
            }
            if (!tagged || ((stored & SLOT_TAG_MASK) >>> 0) === tag) {
                const prev = (tagged ? (stored & SLOT_INDEX_MASK) : stored) - 1
                const prevStart = metadata[prev * METADATA_WORDS + 5]
                const prevEnd = metadata[(prev + 1) * METADATA_WORDS + 5]
                if (prevEnd - prevStart === filenameLength) {
                    let equal = true
                    for (let i = 0; i < filenameLength; ++i) {
                        if (filenames[prevStart + i] !== filenames[filenameOffset + i]) {
                            equal = false
                            break
                        }
                    }
                    if (equal) {
                        if (this._firstDuplicateEnd === 0) {
                            this._firstDuplicateStart = filenameOffset
                            this._firstDuplicateEnd = filenameOffset + filenameLength
                        }
                        return
                    }
                }
            }
            slot = (slot + 1) & mask
        }
    }

    /**
     * Indexes validated ASCII filenames directly in a flat open-addressing
     * table without allocating JS strings unless a duplicate is detected.
     * @returns {string|null} First duplicate filename, if any.
     */
    finishDirectory() {
        const count = this._pendingEntryCount
        if (count <= 0) {
            this._releaseCompactData()
            this._finished = true
            this._promoted = true
            return null
        }
        if (this._streamingIndexed) {
            this._streamingIndexed = false
            if (this._firstDuplicateEnd > this._firstDuplicateStart) {
                const decodeFilename = createDenseZipFilenameDecoder(this._filenames)
                return decodeFilename(this._firstDuplicateStart, this._firstDuplicateEnd)
            }
            this._finished = true
            return null
        }
        let capacity = 16
        const target = count * 2
        while (capacity < target) { capacity <<= 1 }
        const mask = capacity - 1
        const slots = new Uint32Array(capacity)
        const tagged = count <= MAX_TAGGED_ROWS
        const metadata = this._metadata
        const filenames = this._filenames
        const filenamesLength = filenames.length
        for (let row = 0; row < count; ++row) {
            const start = metadata[row * METADATA_WORDS + 5]
            const end = row + 1 < count ? metadata[(row + 1) * METADATA_WORDS + 5] : filenamesLength
            const length = end - start
            let hash = (2166136261 ^ length) | 0
            for (let i = start; i < end; ++i) {
                hash = Math.imul(hash ^ filenames[i], 16777619)
            }
            const tag = tagged ? ((hash & SLOT_TAG_MASK) >>> 0) : 0
            let slot = hash & mask
            for (;;) {
                const stored = slots[slot]
                if (stored === 0) {
                    slots[slot] = (tag | (row + 1)) >>> 0
                    break
                }
                if (!tagged || ((stored & SLOT_TAG_MASK) >>> 0) === tag) {
                    const prev = (tagged ? (stored & SLOT_INDEX_MASK) : stored) - 1
                    const prevStart = metadata[prev * METADATA_WORDS + 5]
                    const prevEnd = prev + 1 < count ? metadata[(prev + 1) * METADATA_WORDS + 5] : filenamesLength
                    if (prevEnd - prevStart === length) {
                        let equal = true
                        for (let i = 0; i < length; ++i) {
                            if (filenames[prevStart + i] !== filenames[start + i]) {
                                equal = false
                                break
                            }
                        }
                        if (equal) {
                            const decodeFilename = createDenseZipFilenameDecoder(filenames)
                            return decodeFilename(start, end)
                        }
                    }
                }
                slot = (slot + 1) & mask
            }
        }
        this._hashSlots = slots
        this._hashMask = mask
        this._hashTagged = tagged
        this._finished = true
        return null
    }

    /**
     * Returns filenames whose first ASCII byte equals `byteA` or `byteB`
     * without allocating strings for non-matching entries.
     * @param {number} byteA
     * @param {number} byteB
     * @returns {string[]}
     */
    getKeysMatchingFirstBytes(byteA, byteB) {
        /** @type {string[]} */
        const matched = []
        if (this._promoted) {
            for (const key of this._entries.keys()) {
                const code = key.charCodeAt(0)
                if (code === byteA || code === byteB) { matched.push(key) }
            }
            return matched
        }
        if (!this._finished || this._totalCount <= 0) { return matched }
        const count = this._totalCount
        const metadata = this._metadata
        const filenames = this._filenames
        const filenamesLength = filenames.length
        const materializedKeys = this._materializedKeys
        /** @type {((start: number, end: number) => string)|null} */
        let decodeFilename = null
        for (let row = 0; row < count; ++row) {
            const materializedKey = materializedKeys?.get(row)
            if (typeof materializedKey === 'string') {
                const code = materializedKey.charCodeAt(0)
                if (code === byteA || code === byteB) { matched.push(materializedKey) }
                continue
            }
            const start = metadata[row * METADATA_WORDS + 5]
            const end = row + 1 < count ? metadata[(row + 1) * METADATA_WORDS + 5] : filenamesLength
            if (end <= start) { continue }
            const first = filenames[start]
            if (first !== byteA && first !== byteB) { continue }
            decodeFilename ??= createDenseZipFilenameDecoder(filenames)
            matched.push(decodeFilename(start, end))
        }
        return matched
    }

    /**
     * Returns filenames whose raw UTF-8/ASCII prefix matches `prefixBytes`
     * without decoding strings for non-matching directory entries.
     * @param {Uint8Array} prefixBytes
     * @returns {string[]}
     */
    getKeysMatchingPrefixBytes(prefixBytes) {
        /** @type {string[]} */
        const matched = []
        const prefixLen = prefixBytes.byteLength
        if (prefixLen === 0) { return matched }
        if (this._promoted) {
            const prefix = new TextDecoder().decode(prefixBytes)
            for (const key of this._entries.keys()) {
                if (key.startsWith(prefix)) { matched.push(key) }
            }
            return matched
        }
        if (!this._finished || this._totalCount <= 0) { return matched }
        const count = this._totalCount
        const metadata = this._metadata
        const filenames = this._filenames
        const filenamesLength = filenames.length
        const materializedKeys = this._materializedKeys
        /** @type {((start: number, end: number) => string)|null} */
        let decodeFilename = null
        /** @type {string|null} */
        let prefixString = null
        for (let row = 0; row < count; ++row) {
            const materializedKey = materializedKeys?.get(row)
            if (typeof materializedKey === 'string') {
                prefixString ??= new TextDecoder().decode(prefixBytes)
                if (materializedKey.startsWith(prefixString)) { matched.push(materializedKey) }
                continue
            }
            const start = metadata[row * METADATA_WORDS + 5]
            const end = row + 1 < count ? metadata[(row + 1) * METADATA_WORDS + 5] : filenamesLength
            if (end - start < prefixLen) { continue }
            let eq = true
            for (let i = 0; i < prefixLen; ++i) {
                if (filenames[start + i] !== prefixBytes[i]) {
                    eq = false
                    break
                }
            }
            if (!eq) { continue }
            decodeFilename ??= createDenseZipFilenameDecoder(filenames)
            matched.push(decodeFilename(start, end))
        }
        return matched
    }

    /**
     * Tests whether any directory filename matches `predicate` without
     * promoting unvisited rows into a full JS Map.
     * @param {(filename: string) => boolean} predicate
     * @returns {boolean}
     */
    someKey(predicate) {
        if (this._promoted) {
            for (const key of this._entries.keys()) {
                if (predicate(key)) { return true }
            }
            return false
        }
        if (!this._finished || this._totalCount <= 0) { return false }
        const count = this._totalCount
        const metadata = this._metadata
        const filenames = this._filenames
        const filenamesLength = filenames.length
        const materializedKeys = this._materializedKeys
        const decodeFilename = createDenseZipFilenameDecoder(filenames)
        for (let row = 0; row < count; ++row) {
            const materializedKey = materializedKeys?.get(row)
            if (typeof materializedKey === 'string') {
                if (predicate(materializedKey)) { return true }
                continue
            }
            const start = metadata[row * METADATA_WORDS + 5]
            const end = row + 1 < count ? metadata[(row + 1) * METADATA_WORDS + 5] : filenamesLength
            if (predicate(decodeFilename(start, end))) { return true }
        }
        return false
    }

    /**
     * @param {string} key
     * @returns {number}
     */
    _findUnmaterializedRow(key) {
        if (!this._finished || this._hashSlots.length === 0) { return -1 }
        const length = key.length
        if (length === 0) { return -1 }
        let hash = (2166136261 ^ length) | 0
        for (let i = 0; i < length; ++i) {
            const code = key.charCodeAt(i)
            if (code < 0x20 || code > 0x7e) { return -1 }
            hash = Math.imul(hash ^ code, 16777619)
        }
        const slots = this._hashSlots
        const mask = this._hashMask
        const tagged = this._hashTagged
        const tag = tagged ? ((hash & SLOT_TAG_MASK) >>> 0) : 0
        const metadata = this._metadata
        const filenames = this._filenames
        const filenamesLength = filenames.length
        const count = this._totalCount
        const materializedKeys = this._materializedKeys
        let slot = hash & mask
        for (;;) {
            const stored = slots[slot]
            if (stored === 0) { return -1 }
            if (!tagged || ((stored & SLOT_TAG_MASK) >>> 0) === tag) {
                const row = (tagged ? (stored & SLOT_INDEX_MASK) : stored) - 1
                if (materializedKeys === null || !materializedKeys.has(row)) {
                    const start = metadata[row * METADATA_WORDS + 5]
                    const end = row + 1 < count ? metadata[(row + 1) * METADATA_WORDS + 5] : filenamesLength
                    if (end - start === length) {
                        let equal = true
                        for (let i = 0; i < length; ++i) {
                            if (filenames[start + i] !== key.charCodeAt(i)) {
                                equal = false
                                break
                            }
                        }
                        if (equal) { return row }
                    }
                }
            }
            slot = (slot + 1) & mask
        }
    }

    /** Materializes the full Map key order on mutation or generic iteration. */
    _promoteToMap() {
        if (this._promoted) { return }
        this._promoted = true
        if (!this._finished || this._totalCount <= 0) {
            this._hashSlots = EMPTY_UINT32
            this._hashMask = 0
            this._materializedKeys = null
            return
        }
        const count = this._totalCount
        const metadata = this._metadata
        const filenames = this._filenames
        const filenamesLength = filenames.length
        const existingEntries = this._entries
        const materializedKeys = this._materializedKeys
        const decodeFilename = createDenseZipFilenameDecoder(filenames)
        /** @type {Map<string, number|import('dictionary-importer').ImportFileEntry>} */
        const promoted = new Map()
        for (let row = 0; row < count; ++row) {
            const existingKey = materializedKeys?.get(row)
            if (typeof existingKey === 'string') {
                const entry = existingEntries.get(existingKey)
                if (typeof entry !== 'undefined') {
                    promoted.set(existingKey, entry)
                    continue
                }
            }
            const start = metadata[row * METADATA_WORDS + 5]
            const end = row + 1 < count ? metadata[(row + 1) * METADATA_WORDS + 5] : filenamesLength
            promoted.set(decodeFilename(start, end), row)
        }
        this._entries = promoted
        this._hashSlots = EMPTY_UINT32
        this._hashMask = 0
        this._materializedKeys = null
    }

    /**
     * @param {string} key
     * @returns {import('dictionary-importer').ImportFileEntry|undefined}
     * @throws {Error} If a cleared catalog still refers to compact metadata.
     */
    get(key) {
        const existing = this._entries.get(key)
        if (typeof existing !== 'undefined') {
            if (typeof existing !== 'number') { return existing }
            return this._materializeRow(key, existing)
        }
        if (this._promoted) { return void 0 }
        const row = this._findUnmaterializedRow(key)
        if (row === -1) { return void 0 }
        return this._materializeRow(key, row)
    }

    /**
     * @param {string} key
     * @param {number} row
     * @returns {import('dictionary-importer').ImportFileEntry}
     * @throws {Error} If a cleared catalog still refers to compact metadata.
     */
    _materializeRow(key, row) {
        const getData = this._getData
        if (getData === null) { throw new Error('Dense ZIP catalog has been cleared') }
        const base = row * METADATA_WORDS
        const filenameOffset = this._metadata[base + 5]
        const entry = /** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ ({
            filename: key,
            rawFilename: this._filenames.subarray(filenameOffset, filenameOffset + key.length),
            offset: this._metadata[base],
            compressedSize: this._metadata[base + 1],
            uncompressedSize: this._metadata[base + 2],
            compressionMethod: this._metadata[base + 3],
            signature: this._metadata[base + 4],
            encrypted: false,
            directory: false,
            getData,
        }))
        this._entries.set(key, entry)
        if (!this._promoted) {
            this._materializedKeys ??= new Map()
            if (row !== this._materializedKeys.size) { this._openedOutOfOrder = true }
            this._materializedKeys.set(row, key)
        }
        this._releaseMaterializedEntry()
        return entry
    }

    /**
     * @param {string} key
     * @returns {boolean}
     */
    has(key) {
        if (this._entries.has(key)) { return true }
        if (this._promoted) { return false }
        return this._findUnmaterializedRow(key) !== -1
    }

    /**
     * Only untouched checked directory slots can skip entry materialization.
     * Obtained or replaced entries may have acquired inline bytes or mutations.
     * @param {string} key
     * @returns {boolean}
     */
    hasUnmaterializedEntry(key) {
        if (this._promoted) { return typeof this._entries.get(key) === 'number' }
        if (this._entries.has(key)) { return false }
        return this._findUnmaterializedRow(key) !== -1
    }

    /**
     * @param {string} key
     * @param {import('dictionary-importer').ImportFileEntry} value
     * @returns {this}
     */
    set(key, value) {
        this._promoteToMap()
        this._mutated = true
        if (typeof this._entries.get(key) === 'number') { this._releaseMaterializedEntry() }
        this._entries.set(key, value)
        return this
    }

    /**
     * @param {string} key
     * @returns {boolean}
     */
    delete(key) {
        this._promoteToMap()
        const value = this._entries.get(key)
        if (!this._entries.delete(key)) { return false }
        this._mutated = true
        if (typeof value === 'number') { this._releaseMaterializedEntry() }
        return true
    }

    /** Release both compact metadata and the reader's archive ownership. */
    clear() {
        this._mutated = true
        this._promoted = true
        this._entries.clear()
        this._pendingEntryCount = 0
        this._releaseCompactData()
    }

    /** Drop the compact copy when fallback consumers have opened every member. */
    _releaseMaterializedEntry() {
        if (--this._pendingEntryCount === 0) {
            // Lazy gets insert in access order. Restore directory order before
            // dropping the row-to-key mapping, unless it already matches.
            if (this._openedOutOfOrder) { this._promoteToMap() }
            this._promoted = true
            this._releaseCompactData()
        }
    }

    /** */
    _releaseCompactData() {
        this._materializedKeys = null
        this._metadata = new Uint32Array(0)
        this._filenames = new Uint8Array(0)
        this._hashSlots = EMPTY_UINT32
        this._hashMask = 0
        this._streamingIndexed = false
        this._getData = null
    }

    /** @returns {MapIterator<string>} */
    keys() {
        this._promoteToMap()
        return this._entries.keys()
    }

    /** @returns {Generator<[string, import('dictionary-importer').ImportFileEntry], void, unknown>} */
    *entries() {
        this._promoteToMap()
        for (const key of this._entries.keys()) {
            yield [key, /** @type {import('dictionary-importer').ImportFileEntry} */ (this.get(key))]
        }
    }

    /** @returns {Generator<import('dictionary-importer').ImportFileEntry, void, unknown>} */
    *values() {
        this._promoteToMap()
        for (const key of this._entries.keys()) {
            yield /** @type {import('dictionary-importer').ImportFileEntry} */ (this.get(key))
        }
    }

    /** @returns {Generator<[string, import('dictionary-importer').ImportFileEntry], void, unknown>} */
    [Symbol.iterator]() { return this.entries() }

    /**
     * @param {(this: unknown, value: import('dictionary-importer').ImportFileEntry, key: string, map: DenseZipFileMap) => void} callback
     * @param {unknown} [thisArg]
     */
    forEach(callback, thisArg) {
        for (const [key, value] of this.entries()) { callback.call(thisArg, value, key, this) }
    }
}
