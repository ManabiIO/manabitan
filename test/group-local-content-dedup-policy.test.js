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

import {describe, expect, test, vi} from 'vitest';
import {GroupLocalContentDedupPolicy} from '../ext/js/dictionary/group-local-content-dedup-policy.js';

/**
 * @param {number[][]} entries Hash1, hash2 and raw length.
 * @returns {{metadata: Uint32Array, rows: Uint32Array, lengths: Uint32Array}}
 */
function columns(entries) {
    return {
        metadata: Uint32Array.from(entries.flatMap(([hash1, hash2, length]) => [0, length, hash1, hash2])),
        rows: Uint32Array.from(entries, (_entry, index) => index),
        lengths: Uint32Array.from(entries, (entry) => entry[2]),
    };
}

/**
 * @param {GroupLocalContentDedupPolicy} policy
 * @param {number[][]} entries
 * @param {number} [offset]
 * @returns {object}
 */
function publish(policy, entries, offset = 0) {
    const input = columns(entries);
    const token = policy.prepare(input.metadata, input.rows, input.lengths, false);
    if (token === null) { throw new Error('Fixture admission failed'); }
    policy.commit(token, Float64Array.from(entries, (_entry, index) => offset + index * 100), input.lengths, 'raw-v6');
    return token;
}

describe('bounded group-local content history', () => {
    test('accepts a small duplicate charge and rejects a group before exceeding the relative bound', () => {
        const policy = new GroupLocalContentDedupPolicy();
        publish(policy, [[10, 20, 10000], [30, 40, 100]]);
        const accepted = columns([[30, 40, 100], [50, 60, 10000]]);
        const token = policy.prepare(accepted.metadata, accepted.rows, accepted.lengths, false);
        expect(token).not.toBeNull();
        if (token === null) { throw new Error('Expected admission'); }
        expect(policy.getPreparedMetrics(token)).toEqual({rawBytes: 10100, possibleDuplicateBytes: 100});
        policy.commit(token, new Float64Array([20000, 20100]), accepted.lengths, 'raw-v6');
        const before = policy.getDiagnostics();
        expect(before.possibleDuplicateBytes * 51).toBeLessThanOrEqual(before.rawBytes);
        const rejected = columns([[10, 20, 10000]]);
        expect(policy.prepare(rejected.metadata, rejected.rows, rejected.lengths, false)).toBeNull();
        expect(policy.getDiagnostics()).toMatchObject({...before, lastRejection: 'duplicate-limit'});
    });

    test('enforces the absolute duplicate limit independently of the ratio', () => {
        const policy = new GroupLocalContentDedupPolicy({duplicateMaxBytes: 5});
        publish(policy, [[1, 2, 10000], [3, 4, 4]]);
        publish(policy, [[3, 4, 4]], 20000);
        const input = columns([[3, 4, 4]]);
        expect(policy.prepare(input.metadata, input.rows, input.lengths, false)).toBeNull();
        expect(policy.getDiagnostics().possibleDuplicateBytes).toBe(4);
    });

    test('has no false negatives for every committed hash pair and length', () => {
        const policy = new GroupLocalContentDedupPolicy();
        const entries = Array.from({length: 1024}, (_value, index) => [index, Math.imul(index, 2654435761) >>> 0, 1]);
        publish(policy, [[0xffffffff, 17, 1_000_000], ...entries]);
        const input = columns(entries);
        const token = policy.prepare(input.metadata, input.rows, input.lengths, false);
        expect(token).not.toBeNull();
        if (token === null) { throw new Error('Expected admission'); }
        expect(policy.getPreparedMetrics(token).possibleDuplicateBytes).toBe(entries.length);
        policy.discardPrepared(token);
    });

    test('charges Bloom collisions conservatively without claiming exact identity', () => {
        const policy = new GroupLocalContentDedupPolicy({bloomBits: 32});
        publish(policy, [[0, 9, 10000]]);
        const input = columns([[32, 9, 10000]]);
        expect(policy.prepare(input.metadata, input.rows, input.lengths, false)).toBeNull();
        expect(policy.getDiagnostics().lastRejection).toBe('duplicate-limit');
    });

    test.each([
        {journalMaxEntries: 1},
        {journalMaxBytes: 47},
        {journalMaxGroups: 1},
    ])('declines before exceeding retained journal capacity %j', (limits) => {
        const policy = new GroupLocalContentDedupPolicy(limits);
        publish(policy, [[10, 20, 10]]);
        const input = columns([[30, 40, 10]]);
        expect(policy.prepare(input.metadata, input.rows, input.lengths, false)).toBeNull();
        expect(policy.getDiagnostics().journalEntries).toBe(1);
        expect(policy.getDiagnostics().lastRejection).toBe('journal-limit');
    });

    test('abandoned or failed reservations do not publish membership, budgets or offsets', () => {
        const policy = new GroupLocalContentDedupPolicy();
        const input = columns([[10, 20, 10000]]);
        const token = policy.prepare(input.metadata, input.rows, input.lengths, false);
        if (token === null) { throw new Error('Expected admission'); }
        expect(() => policy.commit(token, new Float64Array([-1]), input.lengths, 'raw-v6')).toThrow('coordinate');
        policy.discardPrepared(token);
        expect(policy.getDiagnostics()).toMatchObject({rawBytes: 0, possibleDuplicateBytes: 0, journalEntries: 0, bloomBytes: 0});
        publish(policy, [[10, 20, 10000]]);
    });

    test('owns all retained columns and codecs independently of their producers', () => {
        const policy = new GroupLocalContentDedupPolicy();
        const input = columns([[10, 20, 3], [30, 40, 4]]);
        const token = policy.prepare(input.metadata, input.rows, input.lengths, false);
        if (token === null) { throw new Error('Expected admission'); }
        input.metadata.fill(0);
        input.rows.fill(0);
        input.lengths.fill(0);
        const offsets = new Float64Array([100, 200]);
        const lengths = new Uint32Array([3, 4]);
        const names = ['codec-a', 'codec-b'];
        policy.commit(token, offsets, lengths, names);
        offsets.fill(0);
        lengths.fill(0);
        names.fill('changed');
        const seed = vi.fn();
        policy.fallback(seed);
        expect(seed.mock.calls).toEqual([[10, 20, 100, 3, 'codec-a'], [30, 40, 200, 4, 'codec-b']]);
        expect(policy.getDiagnostics()).toMatchObject({global: true, journalEntries: 0, journalBytes: 0, bloomBytes: 0});
    });

    test('fallback preserves same-hash journal entries and resumes a failed seed', () => {
        const policy = new GroupLocalContentDedupPolicy();
        publish(policy, [[10, 20, 3], [10, 20, 3], [30, 40, 4]]);
        const accepted = vi.fn();
        let failed = false;
        expect(() => policy.fallback((...entry) => {
            if (entry[2] === 100 && !failed) {
                failed = true;
                throw new Error('seed failure');
            }
            accepted(...entry);
        })).toThrow('seed failure');
        expect(policy.getDiagnostics().global).toBe(true);
        policy.fallback(accepted);
        expect(accepted.mock.calls).toEqual([
            [10, 20, 0, 3, 'raw-v6'],
            [10, 20, 100, 3, 'raw-v6'],
            [30, 40, 200, 4, 'raw-v6'],
        ]);
        const input = columns([[50, 60, 10]]);
        expect(policy.prepare(input.metadata, input.rows, input.lengths, false)).toBeNull();
    });

    test('adopts owned validated Float64Array offsets for prepacked uniform groups and still validates fallbacks', () => {
        const policy = new GroupLocalContentDedupPolicy();
        const hash1s = new Uint32Array([10, 30]);
        const hash2s = new Uint32Array([20, 40]);
        const lengths = new Uint32Array([3, 4]);
        const token = policy.preparePrepacked(hash1s, hash2s, lengths);
        if (token === null) { throw new Error('Expected admission'); }
        const offsets = new Float64Array([100, 200]);
        policy.commit(token, offsets, lengths, 'raw-v6', {ownedValidatedOffsets: true});

        const secondHash1s = new Uint32Array([50]);
        const secondHash2s = new Uint32Array([60]);
        const secondLengths = new Uint32Array([5]);
        const secondToken = policy.preparePrepacked(secondHash1s, secondHash2s, secondLengths);
        if (secondToken === null) { throw new Error('Expected second admission'); }
        // Mixed codec arrays must still validate coordinates even when ownedValidatedOffsets is set.
        expect(() => policy.commit(secondToken, new Float64Array([-1]), secondLengths, ['raw-v6'], {ownedValidatedOffsets: true})).toThrow('coordinate');
        policy.discardPrepared(secondToken);

        const seed = vi.fn();
        policy.fallback(seed);
        expect(seed.mock.calls).toEqual([
            [10, 20, 100, 3, 'raw-v6'],
            [30, 40, 200, 4, 'raw-v6'],
        ]);
    });

    test('reset invalidates pending work and releases the previous import journal', () => {
        const policy = new GroupLocalContentDedupPolicy();
        publish(policy, [[10, 20, 100]]);
        const input = columns([[30, 40, 100]]);
        const token = policy.prepare(input.metadata, input.rows, input.lengths, false);
        if (token === null) { throw new Error('Expected admission'); }
        policy.discard();
        expect(() => policy.commit(token, new Float64Array([200]), input.lengths, 'raw-v6')).toThrow('no longer current');
        expect(policy.getDiagnostics()).toMatchObject({journalEntries: 0, journalGroups: 0, journalBytes: 0, bloomBytes: 0});
        const seed = vi.fn();
        policy.fallback(seed);
        expect(seed).not.toHaveBeenCalled();
    });
});
