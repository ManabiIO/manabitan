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

import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import {describe, expect, test} from 'vitest';
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js';
import {
    ZIP_COMPRESSION_METHOD_DEFLATE,
    ZIP_COMPRESSION_METHOD_STORE,
    estimateCachedTermEntryContentBytes,
    expandUniformContentDictNames,
    getResolvedTermContentPlanDictName,
    inflateZipMediaContent,
    lowerBoundUint32,
    packContentChunksIntoSlabs,
    packFixedSizeContentChunksIntoSlabs,
    parseContentHashHexPair,
    parseOnlineContentRootManifest,
    resolveArtifactTermContentPlanDictNames,
    setResolvedTermContentPlanDictName,
} from '../ext/js/dictionary/dictionary-database-content-helpers.js';
import {
    BASE_DICTIONARY_SCHEMA_SQL,
    CURRENT_DICTIONARY_SCHEMA_VERSION,
    MAX_SUPPORTED_DICTIONARY_SCHEMA_VERSION,
    ONLINE_CONTENT_SCHEMA_SQL,
    createDictionaryIndexesSql,
    createDropDictionaryIndexesSql,
} from '../ext/js/dictionary/dictionary-database-schema.js';
import {TermContentIntegrityError} from '../ext/js/dictionary/term-content-opfs-store.js';

describe('dictionary-database-content-helpers', () => {
    test('parseContentHashHexPair parses valid 16-hex hashes and rejects invalid inputs', () => {
        expect(parseContentHashHexPair('0123456789abcdef')).toEqual([0x01234567, 0x89abcdef]);
        expect(parseContentHashHexPair('DEADBEEFCAFEBABE')).toEqual([0xdeadbeef, 0xcafebabe]);
        expect(parseContentHashHexPair('short')).toBeNull();
        expect(parseContentHashHexPair('0123456789abcdeg')).toBeNull();
    });

    test('lowerBoundUint32 finds insertion index across boundaries', () => {
        const values = new Uint32Array([2, 4, 4, 8, 12]);
        expect(lowerBoundUint32(values, 0)).toBe(0);
        expect(lowerBoundUint32(values, 4)).toBe(1);
        expect(lowerBoundUint32(values, 5)).toBe(3);
        expect(lowerBoundUint32(values, 99)).toBe(5);
    });

    test('packContentChunksIntoSlabs and packFixedSizeContentChunksIntoSlabs preserve bytes and offsets', () => {
        const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5]), new Uint8Array([6, 7])];
        const variable = packContentChunksIntoSlabs(chunks, 5);
        expect(variable.packedChunks).toHaveLength(2);
        expect([...variable.packedChunks[0]]).toEqual([1, 2, 3, 4, 5]);
        expect([...variable.packedChunks[1]]).toEqual([6, 7]);
        expect([...variable.sourceChunkIndices]).toEqual([0, 0, 1]);
        expect([...variable.sourceChunkLocalOffsets]).toEqual([0, 2, 0]);

        const fixed = packFixedSizeContentChunksIntoSlabs([new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5, 6])], 4, 2);
        expect(fixed.packedChunks).toHaveLength(2);
        expect([...fixed.packedChunks[0]]).toEqual([1, 2, 3, 4]);
        expect([...fixed.packedChunks[1]]).toEqual([5, 6]);
        expect([...fixed.packedRowStarts]).toEqual([0, 2]);
        expect([...fixed.packedRowCounts]).toEqual([2, 1]);
    });

    test('codec name promotion keeps single-codec plans scalar and promotes on mixed codecs', () => {
        /** @type {import('../ext/js/dictionary/dictionary-database-content-helpers.js').ArtifactTermContentDedupPlan} */
        const plan = {
            resolvedFlags: new Uint8Array([1, 1]),
            resolvedOffsets: new Float64Array(2),
            resolvedLengths: new Uint32Array(2),
            resolvedDictNames: null,
            pendingEpochs: null,
            pendingIndexes: null,
            nextEpoch: 1,
        };
        setResolvedTermContentPlanDictName(plan, 0, 'zstd-v1');
        setResolvedTermContentPlanDictName(plan, 1, 'zstd-v1');
        expect(plan.resolvedDictNames).toBeNull();
        expect(resolveArtifactTermContentPlanDictNames(plan, new Uint32Array([0, 1]), 2)).toBe('zstd-v1');

        setResolvedTermContentPlanDictName(plan, 1, 'raw');
        expect(plan.resolvedDictNames).toEqual(['zstd-v1', 'raw']);
        expect(getResolvedTermContentPlanDictName(plan, 0)).toBe('zstd-v1');
        expect(resolveArtifactTermContentPlanDictNames(plan, new Uint32Array([1, 0]), 2)).toEqual(['raw', 'zstd-v1']);
        expect(expandUniformContentDictNames('raw', 3, 2)).toEqual(['raw', 'raw', void 0]);
        expect(estimateCachedTermEntryContentBytes({definitionTags: 'n', glossaryJson: '["ok"]'})).toBeGreaterThan(128);
    });

    test('parseOnlineContentRootManifest validates contiguous intervals and legacy roots', () => {
        expect(parseOnlineContentRootManifest({version: 1, legacy: true}, 0, 0)).toEqual({version: 1, legacy: true, regions: []});
        expect(parseOnlineContentRootManifest({
            version: 1,
            regions: [
                {regionId: 'r0', layoutId: 'l0', logicalStart: 0, logicalLength: 100},
                {regionId: 'r1', layoutId: 'l1', logicalStart: 100, logicalLength: 50},
            ],
        }, 1, 150)).toEqual({
            version: 1,
            regions: [
                {regionId: 'r0', layoutId: 'l0', logicalStart: 0, logicalLength: 100},
                {regionId: 'r1', layoutId: 'l1', logicalStart: 100, logicalLength: 50},
            ],
        });
        expect(() => parseOnlineContentRootManifest({
            version: 1,
            regions: [{regionId: 'r0', layoutId: 'l0', logicalStart: 0, logicalLength: 100}],
        }, 1, 120)).toThrow(TermContentIntegrityError);
    });

    test('inflateZipMediaContent passes through stored bytes and decodes 0-byte DEFLATE streams', async () => {
        const bytes = new Uint8Array([10, 20, 30]);
        expect(await inflateZipMediaContent(bytes, ZIP_COMPRESSION_METHOD_STORE, 3)).toBe(bytes);
        // Standard raw DEFLATE empty final block [0x03, 0x00] decodes to 0 bytes.
        const emptyDeflate = new Uint8Array([0x03, 0x00]);
        const inflatedEmpty = await inflateZipMediaContent(emptyDeflate, ZIP_COMPRESSION_METHOD_DEFLATE, 0);
        expect(inflatedEmpty).toBeInstanceOf(Uint8Array);
        expect(inflatedEmpty.byteLength).toBe(0);
    });
});

describe('dictionary-database-schema', () => {
    test('schema DDL and index builders execute cleanly against SQLite', async () => {
        expect(CURRENT_DICTIONARY_SCHEMA_VERSION).toBe(10);
        expect(MAX_SUPPORTED_DICTIONARY_SCHEMA_VERSION).toBe(14);
        expect(createDictionaryIndexesSql(false)).toEqual([]);
        expect(createDictionaryIndexesSql(true).length).toBeGreaterThan(0);
        expect(createDropDictionaryIndexesSql().length).toBeGreaterThan(createDictionaryIndexesSql(true).length);

        const sqlite3 = await sqlite3InitModule();
        const db = new sqlite3.oo1.DB(':memory:', 'c');
        try {
            db.exec(BASE_DICTIONARY_SCHEMA_SQL);
            db.exec(ONLINE_CONTENT_SCHEMA_SQL);
            for (const sql of createDictionaryIndexesSql(true)) {
                db.exec(sql);
            }
            for (const sql of createDropDictionaryIndexesSql()) {
                db.exec(sql);
            }
        } finally {
            db.close();
        }
    });

    test('re-applies static pragmas when DictionaryDatabase._db is replaced', () => {
        const makeMockDb = () => {
            /** @type {string[]} */
            const executed = [];
            return {
                executed,
                exec(/** @type {string} */ sql) { executed.push(sql); },
            };
        };
        const database = new DictionaryDatabase();
        const db1 = makeMockDb();
        Reflect.set(database, '_db', db1);
        Reflect.get(database, '_applyRuntimePragmas').call(database);
        expect(db1.executed).toContain('PRAGMA foreign_keys = OFF');
        db1.executed.length = 0;
        Reflect.get(database, '_applyRuntimePragmas').call(database);
        expect(db1.executed).not.toContain('PRAGMA foreign_keys = OFF');

        const db2 = makeMockDb();
        Reflect.set(database, '_db', db2);
        Reflect.get(database, '_applyRuntimePragmas').call(database);
        expect(db2.executed).toContain('PRAGMA journal_mode = WAL');
        expect(db2.executed).toContain('PRAGMA foreign_keys = OFF');
    });
});
