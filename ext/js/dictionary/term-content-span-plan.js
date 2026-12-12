/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2016-2022  Yomichan Authors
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

const MAX_COALESCED_CONTENT_RUNS = 4096;
const MIN_CONTENT_SPANS_PER_COALESCED_RUN = 4;

/**
 * Plans logical term-content spans into target-sized Zstd compression blocks
 * and opportunistically coalesces contiguous source-offset runs.
 * @param {Uint32Array} sourceLengths
 * @param {number} targetBytes
 * @param {Uint32Array|null} [sourceOffsets]
 * @returns {{packedChunkLengths: Uint32Array, blockStartIndexes: Uint32Array, compressionSpans: {offsets: Uint32Array, lengths: Uint32Array, blockStartIndexes: Uint32Array}|null}}
 * @throws {RangeError} If a planned block cannot use the 32-bit storage format.
 */
export function planContentSpansIntoSlabs(sourceLengths, targetBytes, sourceOffsets = null) {
    /** @type {number[]} */
    const packedChunkLengths = [];
    /** @type {number[]} */
    const blockStartIndexes = [0];
    // Every original span was checked before this synchronous planner. Only
    // owned columns can retain that validation while runs are constructed;
    // shared metadata stays on the original worker validation path.
    const runCapacity = sourceOffsets !== null ?
        Math.min(MAX_COALESCED_CONTENT_RUNS, Math.floor(sourceLengths.length / MIN_CONTENT_SPANS_PER_COALESCED_RUN)) :
        0;
    let runOffsets = runCapacity > 0 ? new Uint32Array(runCapacity) : null;
    let runLengths = runCapacity > 0 ? new Uint32Array(runCapacity) : null;
    /** @type {number[]|null} */
    let runBlockStartIndexes = runCapacity > 0 ? [0] : null;
    let runCount = 0;
    let runEnd = 0;
    let startIndex = 0;
    while (startIndex < sourceLengths.length) {
        const firstBlockRun = runCount;
        let totalBytes = 0;
        let endIndex = startIndex;
        while (endIndex < sourceLengths.length) {
            const nextBytes = sourceLengths[endIndex];
            if (totalBytes > 0 && (totalBytes + nextBytes) > targetBytes && nextBytes > 0) {
                break;
            }
            totalBytes += nextBytes;
            if (runOffsets !== null && runLengths !== null && sourceOffsets !== null) {
                const offset = sourceOffsets[endIndex];
                if (runCount > firstBlockRun && offset === runEnd) {
                    runLengths[runCount - 1] += nextBytes;
                } else if (runCount < runCapacity) {
                    runOffsets[runCount] = offset;
                    runLengths[runCount] = nextBytes;
                    ++runCount;
                } else {
                    // Fragmented input keeps the original plan. Staging is
                    // capped at 32 KiB of columns, with no extra full-span pass.
                    runOffsets = null;
                    runLengths = null;
                    runBlockStartIndexes = null;
                }
                runEnd = offset + nextBytes;
            }
            ++endIndex;
        }
        if (totalBytes > 0xffffffff) {
            throw new RangeError('Packed term content block exceeds the 32-bit storage format');
        }
        packedChunkLengths.push(totalBytes);
        blockStartIndexes.push(endIndex);
        runBlockStartIndexes?.push(runCount);
        startIndex = endIndex;
    }
    return {
        packedChunkLengths: Uint32Array.from(packedChunkLengths),
        blockStartIndexes: Uint32Array.from(blockStartIndexes),
        compressionSpans: runOffsets !== null && runLengths !== null && runBlockStartIndexes !== null ?
            {
                offsets: runOffsets.subarray(0, runCount),
                lengths: runLengths.subarray(0, runCount),
                blockStartIndexes: Uint32Array.from(runBlockStartIndexes),
            } :
            null,
    };
}
