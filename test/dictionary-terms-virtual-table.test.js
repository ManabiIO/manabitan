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
import {registerTermsVirtualTableModule} from '../ext/js/dictionary/dictionary-terms-virtual-table.js';

describe('registerTermsVirtualTableModule', () => {
    test('serves filtered read-only SQL queries backed by the term record store', async () => {
        const sqlite3 = await sqlite3InitModule();
        const db = new sqlite3.oo1.DB(':memory:', 'c');
        try {
            const records = new Map([
                [1, {
                    dictionary: 'storage-jmdict',
                    expression: '日本',
                    reading: 'にほん',
                    expressionReverse: '本日',
                    readingReverse: 'んほに',
                    entryContentOffset: 16,
                    entryContentLength: 64,
                    entryContentDictName: 'raw',
                    score: 100,
                    sequence: 1582710,
                }],
                [2, {
                    dictionary: 'storage-jmdict',
                    expression: '日本語',
                    reading: 'にほんご',
                    expressionReverse: '語本日',
                    readingReverse: 'ごんほに',
                    entryContentOffset: 80,
                    entryContentLength: 48,
                    entryContentDictName: 'zstd',
                    score: 90,
                    sequence: 1463770,
                }],
            ]);
            /** @type {Map<number, {ids: number[], index: number}>} */
            const cursorState = new Map();
            registerTermsVirtualTableModule({
                sqlite3,
                db,
                termRecordStore: {
                    size: records.size,
                    getAllIds: () => records.keys(),
                    getById: (id) => records.get(id),
                },
                cursorState,
                asNumber: (value, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback),
                asString: (value) => (typeof value === 'string' ? value : String(value ?? '')),
                getTermRecordStorageName: (name) => (name === 'JMdict' ? 'storage-jmdict' : name),
                getDictionaryNameForTermRecordStorage: (storage) => (storage === 'storage-jmdict' ? 'JMdict' : storage),
            });

            db.exec('CREATE VIRTUAL TABLE terms USING manabitan_terms');

            const byExpression = db.selectObjects(
                'SELECT rowid, dictionary, expression, reading, score, sequence, entryContentOffset, entryContentLength, entryContentDictName FROM terms WHERE dictionary = $dict AND expression = $expr',
                {$dict: 'JMdict', $expr: '日本'},
            );
            expect(byExpression).toEqual([{
                rowid: 1,
                dictionary: 'JMdict',
                expression: '日本',
                reading: 'にほん',
                score: 100,
                sequence: 1582710,
                entryContentOffset: 16,
                entryContentLength: 64,
                entryContentDictName: 'raw',
            }]);

            const bySequence = db.selectObjects(
                'SELECT rowid, expression FROM terms WHERE sequence = $seq',
                {$seq: 1463770},
            );
            expect(bySequence).toEqual([{rowid: 2, expression: '日本語'}]);

            expect(() => db.exec("INSERT INTO terms(dictionary, expression) VALUES ('JMdict', '猫')")).toThrow();
            expect(cursorState.size).toBe(0);
        } finally {
            db.close();
        }
    });
});
