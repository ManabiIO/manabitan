/*
 * Copyright (C) 2026  Manabitan authors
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

import {createTermKeyHashState, finishTermKeyHashState, hashTermKeyBytes} from './term-key-hash.js';

const MAX_COMPACT_INDEX_BYTES = 8 * 1024 * 1024;
const REQUEST_WORD_COUNT = 22;

/** @typedef {import('./term-lookup-index.js').PersistedTermLookupIndex} PersistedTermLookupIndex */
/** @typedef {(bytes: Uint8Array, index: PersistedTermLookupIndex) => boolean} ValidateCompactIndex */

/** @typedef {{validate: ValidateCompactIndex, checksum: (bytes: Uint8Array) => number}} NativeLookupChecks */

/** @type {Promise<NativeLookupChecks|null>|null} */
let validatorPromise = null;

/**
 * Starts only for a nonempty exact lookup selection, while the store opens
 * the index and record snapshots. The regular validator owns all fallbacks.
 * @returns {Promise<NativeLookupChecks|null>}
 */
export function loadNativeLookupChecks() {
    validatorPromise ??= (async () => {
        const response = await fetch(new URL('../../lib/term-lookup-compact-validator.wasm', import.meta.url));
        if (!response.ok) { return null; }
        const {instance} = await WebAssembly.instantiate(await response.arrayBuffer());
        const validate = createCompactIndexValidator(instance);
        return validate === null ? null : {validate, checksum: createIndexChecksum(instance)};
    })().catch(() => null);
    return validatorPromise;
}

/**
 * Hash large selected-index sections in the validator's already allocated heap.
 * Both operations are synchronous and keep no borrowed views between calls.
 * @param {WebAssembly.Instance} instance
 * @returns {(bytes: Uint8Array) => number}
 */
export function createIndexChecksum(instance) {
    const {memory, __heap_base: heapBase, updateTermKeyHashStripes} = instance.exports;
    if (!(memory instanceof WebAssembly.Memory) || !(heapBase instanceof WebAssembly.Global) ||
    typeof heapBase.value !== 'number' || typeof updateTermKeyHashStripes !== 'function') { return hashTermKeyBytes; }

    const lanesStart = Math.ceil(heapBase.value / 16) * 16;
    const dataStart = lanesStart + 16;
    return (bytes) => {
        const capacity = Math.min(256 * 1024, Math.floor((memory.buffer.byteLength - dataStart) / 16) * 16);
        if (bytes.byteLength < 16 * 1024 || capacity < 4096) { return hashTermKeyBytes(bytes); }
        const state = createTermKeyHashState();
        const lanes = new Uint32Array(memory.buffer, lanesStart, 4);
        const scratch = new Uint8Array(memory.buffer, dataStart, capacity);
        lanes.set(state.lanes);
        const end = bytes.length - bytes.length % 16;
        for (let offset = 0; offset < end; offset += capacity) {
            const part = bytes.subarray(offset, Math.min(end, offset + capacity));
            scratch.set(part);
            updateTermKeyHashStripes(lanesStart, dataStart, part.length / 16);
        }
        state.lanes = [...lanes];
        state.tail = [...bytes.subarray(end)];
        return finishTermKeyHashState(state, bytes.length);
    };
}

/**
 * @param {WebAssembly.Instance} instance
 * @returns {ValidateCompactIndex|null}
 */
export function createCompactIndexValidator(instance) {
    const {memory, __heap_base: heapBase, validateCompactIndex} = instance.exports;
    if (
        !(memory instanceof WebAssembly.Memory) ||
        !(heapBase instanceof WebAssembly.Global) ||
        typeof heapBase.value !== 'number' ||
        typeof validateCompactIndex !== 'function'
    ) { return null; }

    const requestStart = heapBase.value;
    const payloadStart = Math.ceil((requestStart + REQUEST_WORD_COUNT * 4) / 8) * 8;
    return (bytes, index) => {
        if (!(index.sequenceKeys instanceof Int32Array) || bytes.byteLength > MAX_COMPACT_INDEX_BYTES) {
            return false;
        }
        try {
            return validateCompact(bytes, index, memory, requestStart, validateCompactIndex, payloadStart);
        } catch (_) {
            return false;
        }
    };
}

/**
 * All views come from the compact layout parser. Copy the row keys and derived
 * tables into WASM and give the validator offsets into that copy.
 * @param {Uint8Array} bytes
 * @param {PersistedTermLookupIndex} index
 * @param {WebAssembly.Memory} memory
 * @param {number} requestStart
 * @param {Function} validateCompactIndex
 * @param {number} payloadStart
 * @returns {boolean}
 */
function validateCompact(bytes, index, memory, requestStart, validateCompactIndex, payloadStart) {
    const {
        keyHeads,
        keyNext,
        expressionPostingRows,
        expressionPostingOffsets,
        expressionKeys,
        readingPostingRows,
        readingPostingOffsets,
        readingKeys,
        sequenceHeads,
        sequenceNext,
        sequenceKeys,
        sequencePostingRows,
        sequencePostingOffsets,
        sequenceRowKeys,
    } = index;
    const rowCount = expressionKeys.length;
    // An odd key count puts expressionKeys halfway through a four-byte word.
    // Keep the following int32 sequence keys aligned in WASM.
    const relativeStart = expressionKeys.byteOffset - bytes.byteOffset;
    const copyStart = relativeStart - (relativeStart % 4);
    const columns = bytes.subarray(copyStart);
    const scratchStart = payloadStart + columns.byteLength;
    const required = scratchStart + keyNext.length + sequenceKeys.length + rowCount;
    const missing = required - memory.buffer.byteLength;
    if (missing > 0) {
        memory.grow(Math.ceil(missing / 65536));
    }

    new Uint8Array(memory.buffer, payloadStart, columns.byteLength).set(columns);
    /**
     * @param {ArrayBufferView} view
     * @returns {number}
     */
    const offset = (view) => payloadStart + view.byteOffset - columns.byteOffset;
    // This layout matches CompactIndex in the bundled validator. Indices are
    // uint16; compact sequence values are nonnegative int32.
    new Uint32Array(memory.buffer, requestStart, REQUEST_WORD_COUNT).set([
        offset(keyHeads),
        keyHeads.length,
        offset(keyNext),
        keyNext.length,
        offset(expressionPostingRows),
        offset(expressionPostingOffsets),
        offset(expressionKeys),
        rowCount,
        offset(readingPostingRows),
        offset(readingPostingOffsets),
        offset(readingKeys),
        readingPostingRows.length,
        offset(sequenceHeads),
        sequenceHeads.length,
        offset(sequenceNext),
        offset(sequenceKeys),
        sequenceKeys.length,
        offset(sequencePostingRows),
        offset(sequencePostingOffsets),
        offset(sequenceRowKeys),
        sequencePostingRows.length,
        scratchStart,
    ]);
    return validateCompactIndex(requestStart) === 1;
}
