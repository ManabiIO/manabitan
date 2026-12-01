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
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import {afterEach, describe, expect, test, vi} from 'vitest';
import {createArtifactTermRecordChunkWithResolvedContent, TermRecordOpfsStore} from '../ext/js/dictionary/term-record-opfs-store.js';

/**
 * @param {Int32Array|number[]} scoreList
 * @returns {{rowCount: number, scoreList: Int32Array|number[], resolvedContentReferences: {uniqueIndexList: Uint32Array, offsets: Float64Array, lengths: Uint32Array}}}
 */
function fixture(scoreList) {
    const count = scoreList.length;
    return createArtifactTermRecordChunkWithResolvedContent(
        {rowCount: count, scoreList},
        Uint32Array.from({length: count}, (_, i) => (i * 7) % count),
        Float64Array.from({length: count}, (_, i) => 2 ** 40 + i * 19),
        Uint32Array.from({length: count}, (_, i) => i % 253),
    );
}

/**
 * @param {ReturnType<typeof fixture>} chunk
 * @returns {Uint8Array}
 */
function encode(chunk) {
    return new TermRecordOpfsStore()._encodeArtifactRecordFields(chunk, [], [], 2 ** 40);
}

afterEach(() => { vi.restoreAllMocks(); });

describe('compact record outlier scores', () => {
    test.each([
        [-10200, -200, -10201, 999800, 1999800, -5010000, -201],
        [-2147483648, 2147483647, -257, 256, -256, 255, 0],
        [50, 75, 100],
    ])('preserves first-use score order and complete field bytes: %j', (...values) => {
        const scores = Int32Array.from({length: 4096}, (_, i) => values[i % values.length]);
        expect(encode(fixture(scores))).toEqual(encode(fixture([...scores])));
    });

    test.each([64, 512])('avoids repeated Map lookups for eligible outlier scores at %i rows', (count) => {
        const chunk = fixture(new Int32Array(count).fill(-10200));
        const get = vi.spyOn(Map.prototype, 'get');
        const actual = encode(chunk);
        const lookups = get.mock.calls.filter(([score]) => score === -10200).length;
        get.mockRestore();
        expect(lookups).toBe(2);
        expect(actual).toEqual(encode(fixture([...chunk.scoreList])));
    });

    test('keeps unproven, accessor-backed and shared score columns on their existing path', () => {
        const score = -10200;
        const accessor = fixture(new Int32Array(512).fill(score));
        const scores = accessor.scoreList;
        const readScores = vi.fn(() => scores);
        Object.defineProperty(accessor, 'scoreList', {get: readScores});
        const proxyScores = fixture(new Proxy(new Int32Array(512).fill(score), {
            get: (target, property) => Reflect.get(target, property, target),
        }));
        const shared = fixture(new Int32Array(new SharedArrayBuffer(512 * 4)).fill(score));
        const short = fixture(new Int32Array(63).fill(score));
        for (const chunk of [
            {...fixture(new Int32Array(512).fill(score))},
            new Proxy(fixture(new Int32Array(512).fill(score)), {}),
            accessor,
            proxyScores,
            shared,
            short,
        ]) {
            const get = vi.spyOn(Map.prototype, 'get');
            const actual = encode(chunk);
            const lookups = get.mock.calls.filter(([value]) => value === score).length;
            get.mockRestore();
            expect(lookups).toBe(chunk.rowCount);
            expect(actual).toEqual(encode(fixture(new Array(chunk.rowCount).fill(score))));
        }
        expect(readScores).toHaveBeenCalledTimes(accessor.rowCount + 2);
    });

    test('does not add coercions to proxy-backed outlier scores', () => {
        const valueOf = vi.fn(() => -10200);
        const boxedScore = {valueOf};
        const scores = new Proxy(new Int32Array(512), {
            get: (target, property) => (typeof property === 'string' && /^\d+$/.test(property) ?
                boxedScore :
                Reflect.get(target, property, target)),
        });
        const actual = encode(fixture(scores));
        expect(valueOf).toHaveBeenCalledTimes(scores.length + 1);
        expect(actual).toEqual(encode(fixture(new Array(scores.length).fill(-10200))));
    });

    test('keeps distinct scores distinct when bounded-cache buckets collide', () => {
        const seen = new Map();
        let first = 0;
        let second = 0;
        for (let score = 1000; score < 2000; ++score) {
            const bucket = Math.imul(score, 0x9e3779b1) >>> 24;
            const previous = seen.get(bucket);
            if (typeof previous === 'number') {
                first = previous;
                second = score;
                break;
            }
            seen.set(bucket, score);
        }
        expect(first).not.toBe(second);
        const values = [first, first, first, second, second, second];
        const scores = Int32Array.from({length: 4096}, (_, i) => values[i % values.length]);
        expect(encode(fixture(scores))).toEqual(encode(fixture([...scores])));
    });

    test('does not retain score indexes across invocations or mutate earlier output', () => {
        const scores = Int32Array.from({length: 512}, (_, i) => (i % 2 === 0 ? -10200 : 999800));
        const chunk = fixture(scores);
        const first = encode(chunk);
        const snapshot = Uint8Array.from(first);
        scores.fill(-5010000);
        expect(encode(chunk)).toEqual(encode(fixture([...scores])));
        expect(first).toEqual(snapshot);
    });

    test('preserves legacy fallback after encoding repeated outlier scores', () => {
        const scores = Int32Array.from({length: 512}, (_, i) => (i % 2 === 0 ? -10200 : 999800));
        const direct = fixture(scores);
        const generic = fixture([...scores]);
        direct.resolvedContentReferences.lengths[300] = 65535;
        generic.resolvedContentReferences.lengths[300] = 65535;
        const actual = encode(direct);
        expect(actual.byteLength).toBe(scores.length * 12);
        expect(actual).toEqual(encode(generic));
    });

    test.each([65534, 65535, 65536])('preserves score-table capacity with %i distinct scores', (distinct) => {
        const scores = Int32Array.from({length: distinct + 6}, (_, i) => {
            if (i < 3) { return 1000; }
            return i < distinct + 2 ? i + 998 : distinct + 999;
        });
        const actual = encode(fixture(scores));
        expect(actual.byteLength).toBe(distinct < 65535 ? 16 + distinct * 4 + scores.length * 8 : scores.length * 12);
        expect(actual).toEqual(encode(fixture([...scores])));
    });
});
