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

import {RAW_TERM_CONTENT_TOKEN_DICT_NAME} from './raw-term-content.js';
import {peekBorrowedTermContent, takeBorrowedTermContent} from './term-content-borrowed-lease.js';
import {peekOwnedTermContent, takeOwnedTermContent} from './term-content-ownership.js';
import {initializeTermContentPlanResolution} from './term-content-plan-resolution.js';

/** @typedef {import('./dictionary-database.js').ArtifactTermContentDedupPlan} ContentPlan */
/** @typedef {Awaited<ReturnType<import('./dictionary-database.js').DictionaryDatabase['_resolveArtifactTermContentDedup']>> & {contentDedupPlan: ContentPlan}} GroupLocalDedup */

/**
 * A bounded storage tradeoff: keep every exact native-group identity, without
 * registering values in the import's cross-group lookup index. The ordinary
 * content and record writers still own persistence, validation and rollback.
 * The exact source is either privately owned or held by the ordered parser's
 * active borrowed lease. Its existing release barrier remains unchanged.
 * No hash is used as evidence that two definitions are equal.
 * @param {import('./dictionary-database.js').ArtifactTermContentChunk} chunk
 * @param {(candidate: GroupLocalDedup) => boolean} [admit]
 * @returns {GroupLocalDedup|null}
 * @throws {RangeError} If a witnessed native plan has inconsistent columns.
 */
export function takeGroupLocalTermContent(chunk, admit = () => true) {
    const plan = chunk.contentDedupPlan;
    const source = chunk.contentBytesBuffer;
    const metadata = chunk.contentMetaList;
    const rowIds = chunk.contentUniqueIndexList;
    const count = chunk.rowCount;
    if (
        plan?.resolutionDeferred !== true ||
        chunk.useResolvedContentReferences !== true ||
        chunk.contentRowStart !== 0 || plan.sourceRowCount !== count ||
        !Number.isSafeInteger(count) || count <= 0 ||
        chunk.uniformContentDictName !== RAW_TERM_CONTENT_TOKEN_DICT_NAME ||
        chunk.contentDictNameList !== null ||
        !(source instanceof Uint8Array) || chunk.contentBytesBaseOffset !== 0 ||
        !(metadata instanceof Uint32Array) || !(rowIds instanceof Uint32Array) ||
        rowIds.length !== count ||
        !(plan.uniqueRowIndexes instanceof Uint32Array) ||
        typeof plan.uniqueCount !== 'number' ||
        !Number.isSafeInteger(plan.uniqueCount) || plan.uniqueCount <= 0 || plan.uniqueCount > count ||
        plan.uniqueRowIndexes.length !== plan.uniqueCount
    ) { return null; }
    // A public callback alone does not establish a live parser lease. Keep the
    // exact view; an alias cannot inherit its private ownership or lease witness.
    // The bounded decision must precede the one-time claim and plan mutation.
    const ownsSource = peekOwnedTermContent(source);
    const release = chunk.releaseBorrowedContent;
    if (!ownsSource && !peekBorrowedTermContent(source, release)) { return null; }
    const uniqueCount = plan.uniqueCount;
    const uniqueRows = plan.uniqueRowIndexes;
    const uniqueMetadata = chunk.contentMetaByUniqueIndex === true;
    if (metadata.length !== (uniqueMetadata ? uniqueCount : count) * 4) {
        throw new RangeError('Group-local content metadata does not cover its native group');
    }
    const offsets = new Uint32Array(uniqueCount);
    const lengths = new Uint32Array(uniqueCount);
    let previousRow = -1;
    for (let i = 0; i < uniqueCount; ++i) {
        const row = uniqueRows[i];
        if (row <= previousRow || row >= count || rowIds[row] !== i) {
            throw new RangeError('Group-local content identities are not canonical');
        }
        previousRow = row;
        const index = (uniqueMetadata ? i : row) * 4;
        const offset = metadata[index];
        const length = metadata[index + 1];
        if (offset > source.byteLength || length > source.byteLength - offset) {
            throw new RangeError('Group-local content span exceeds its source buffer');
        }
        offsets[i] = offset;
        lengths[i] = length;
    }
    for (let row = 0; row < count; ++row) {
        const id = rowIds[row];
        if (id >= uniqueCount || uniqueRows[id] > row) {
            throw new RangeError('Group-local row references an unavailable identity');
        }
        if (!uniqueMetadata) {
            const index = row * 4;
            const canonical = uniqueRows[id] * 4;
            for (let field = 0; field < 4; ++field) {
                if (metadata[index + field] !== metadata[canonical + field]) {
                    throw new RangeError('Group-local row disagrees with its exact content identity');
                }
            }
        }
    }
    /** @type {GroupLocalDedup} */
    const candidate = {
        contentOffsets: new Float64Array(0),
        contentLengths: new Uint32Array(0),
        resolvedContentDictNames: RAW_TERM_CONTENT_TOKEN_DICT_NAME,
        pendingContentBytes: [],
        pendingContentHash1s: new Uint32Array(0),
        pendingContentHash2s: new Uint32Array(0),
        pendingContentDictNames: null,
        pendingRowToUniqueIndex: null,
        pendingContentCount: uniqueCount,
        pendingContentSpans: {buffer: source, offsets, lengths},
        uniformContentDictName: RAW_TERM_CONTENT_TOKEN_DICT_NAME,
        pendingHitCount: count - uniqueCount,
        persistedHitCount: 0,
        exactFallbackCount: 0,
        contentDedupPlan: plan,
        pendingPlanUniqueIndexes: [],
        pendingPlanUniqueStart: 0,
    };
    if (
        !admit(candidate) ||
        !(ownsSource ? takeOwnedTermContent(source) : takeBorrowedTermContent(source, release))
    ) { return null; }
    initializeTermContentPlanResolution(plan);
    plan.nextUnresolvedUniqueIndex = uniqueCount;
    return candidate;
}
