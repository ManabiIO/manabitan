/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {describe, expect, test} from 'vitest';
import {buildTermLookupFilterFromBase, termLookupFilterMayContain} from '../ext/js/dictionary/term-lookup-route.js';
import {createTermRecordPreinternedPlanBuilder} from '../ext/js/dictionary/term-record-preinterned-plan.js';
import {
    appendExactRowMatches,
    encodePersistedTermLookupIndexFromPreinternedPlan,
    copyTermLookupWriterPayload,
    encodePersistedTermLookupIndexFromValidatedPreinternedPlan,
    encodePersistedTermLookupIndex,
    findExactRows,
    appendPrefixIdMatches,
    findPrefixRows,
    findSequenceRows,
    getPersistedTermKeyBytes,
    getPersistedTermSequence,
    getNativeTermLookupEncoding,
    hashTermLookupKeyBytes,
    parseChecksummedPersistedTermLookupIndex,
    parsePersistedTermLookupIndex,
    rememberNativeTermLookupEncoding,
    rebuildPersistedTermLookupIndexFromBase,
    splitPersistedTermLookupIndex,
} from '../ext/js/dictionary/term-lookup-index.js';

/**
 * @param {import('../ext/js/dictionary/term-lookup-index.js').PersistedTermLookupIndex} index
 * @param {Uint8Array} query
 * @param {boolean} [reverse=false]
 * @returns {{expression: Array<{row: number, exact: boolean}>, reading: Array<{row: number, exact: boolean}>}}
 */
function findPrefixRowMatches(index, query, reverse = false) {
    /** @type {Array<{id: number, exact: boolean}>} */
    const expression = [];
    /** @type {Array<{id: number, exact: boolean}>} */
    const reading = [];
    appendPrefixIdMatches(index, query, expression, reading, 0, reverse);
    return {
        expression: expression.map(({id, exact}) => ({row: id, exact})),
        reading: reading.map(({id, exact}) => ({row: id, exact})),
    };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * @param {string} value
 * @returns {Uint8Array}
 */
function bytes(value) {
    return encoder.encode(value);
}

/**
 * @param {Array<{expression: string, reading?: string|null, sequence?: number|null}>} rows
 * @returns {import('../ext/js/dictionary/term-lookup-index.js').PersistedTermLookupIndex}
 */
function createIndex(rows) {
    return parsePersistedTermLookupIndex(encodePersistedTermLookupIndex(rows.map(({expression, reading = null, sequence = null}) => ({
        expressionBytes: bytes(expression),
        readingBytes: reading === null ? null : bytes(reading),
        sequence,
    }))));
}


/**
 * @param {Uint8Array} payload
 * @returns {import('../ext/js/dictionary/term-lookup-index.js').NativeTermLookupEncodingProof}
 */
function nativeProof(payload) {
    const {base, derived} = splitPersistedTermLookupIndex(payload);
    return {
        baseLength: base.byteLength,
        derivedLength: derived.byteLength,
        baseHash: hashTermLookupKeyBytes(base),
        derivedHash: hashTermLookupKeyBytes(derived),
    };
}

describe('persisted term lookup index', () => {
    test('reuses native structural proof only for the checksummed writer range', () => {
        const input = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('𠮷野'), readingBytes: bytes('よしの'), sequence: 5},
            {expressionBytes: bytes('日本'), readingBytes: bytes('にほん'), sequence: 3},
            {expressionBytes: bytes('日本'), readingBytes: null, sequence: 3},
        ]);
        const expected = parseChecksummedPersistedTermLookupIndex(input);
        let validations = 0;
        const validate = () => {
            ++validations;
            return false;
        };
        const retained = new Uint8Array(40 + input.byteLength);
        rememberNativeTermLookupEncoding(input, nativeProof(input));
        const proof = getNativeTermLookupEncoding(input);
        if (proof === null) { throw new Error('Expected native proof'); }
        copyTermLookupWriterPayload(retained, 40, input, proof);
        const payload = retained.subarray(40);
        const evidence = {chunk: retained, baseHash: proof.baseHash, derivedHash: proof.derivedHash};
        const actual = parseChecksummedPersistedTermLookupIndex(payload, validate, evidence);
        expect(validations).toBe(0);
        for (const query of ['𠮷野', 'よしの', '日本', 'にほん', '両ゃ測', 'missing']) {
            for (const field of /** @type {const} */ (['expression', 'reading'])) {
                expect(findExactRows(actual, bytes(query), field)).toEqual(findExactRows(expected, bytes(query), field));
            }
        }
        expect(findSequenceRows(actual, 3)).toEqual(findSequenceRows(expected, 3));
        parseChecksummedPersistedTermLookupIndex(payload, validate, {...evidence, chunk: retained.subarray(0)});
        parseChecksummedPersistedTermLookupIndex(new Uint8Array(payload), validate, evidence);
        parseChecksummedPersistedTermLookupIndex(payload, validate);
        parseChecksummedPersistedTermLookupIndex(payload, validate, {...evidence, derivedHash: evidence.derivedHash ^ 1});
        expect(validations).toBe(4);
        copyTermLookupWriterPayload(retained, 40, new Uint8Array(input), proof);
        parseChecksummedPersistedTermLookupIndex(payload, validate, evidence);
        expect(validations).toBe(5);
    });

    test('fully validates unproven and wide-format lookup payloads', () => {
        const malformed = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('猫'), readingBytes: null, sequence: null},
        ]);
        const {derived} = splitPersistedTermLookupIndex(malformed);
        new Uint16Array(derived.buffer, derived.byteOffset + 32, 1)[0] = 0xfffe;
        const forged = {bytes: malformed, nativeEncodingProof: nativeProof(malformed)};
        const plain = new Uint8Array(40 + forged.bytes.byteLength);
        copyTermLookupWriterPayload(plain, 40, forged.bytes, forged.nativeEncodingProof);
        expect(() => parseChecksummedPersistedTermLookupIndex(plain.subarray(40), null, {
            chunk: plain,
            ...forged.nativeEncodingProof,
        })).toThrow();

        const wide = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('𠮷'), readingBytes: null, sequence: 0x100000000},
        ]);
        rememberNativeTermLookupEncoding(wide, nativeProof(wide));
        const retained = new Uint8Array(40 + wide.byteLength);
        copyTermLookupWriterPayload(retained, 40, wide, getNativeTermLookupEncoding(wide));
        let checked = false;
        const validate = () => {
            checked = true;
            return false;
        };
        const index = parseChecksummedPersistedTermLookupIndex(retained.subarray(40), validate, {
            chunk: retained,
            ...nativeProof(wide),
        });
        expect(checked).toBe(true);
        expect(getPersistedTermSequence(index, 0)).toBe(0x100000000);
    });
    test('preinterns duplicate strings exactly across capacity growth', () => {
        const planBuilder = createTermRecordPreinternedPlanBuilder(2);
        const values = Array.from({length: 257}, (_, index) => bytes(`term-${index}`));
        const indexes = values.map((value) => planBuilder.internStringBytes(value));

        expect(values.map((value) => planBuilder.internStringBytes(new Uint8Array(value)))).toEqual(indexes);
        const plan = planBuilder.buildPlan(
            Uint32Array.from(indexes),
            Uint32Array.from([...indexes].reverse()),
        );
        expect(plan.stringLengths).toHaveLength(values.length);
        expect(plan.expressionIndexes).toEqual(Uint32Array.from(indexes));
        expect(plan.readingIndexes).toEqual(Uint32Array.from([...indexes].reverse()));
        expect(decoder.decode(plan.stringsBuffer)).toBe(
            values.map((value) => decoder.decode(value)).join(''),
        );
    });

    test('builds byte-identical indexes directly from preinterned parser plans', () => {
        const strings = ['食べる', 'たべる', 'する'];
        const stringBytes = strings.map(bytes);
        const planBuilder = createTermRecordPreinternedPlanBuilder();
        const stringIndexes = stringBytes.map((value) => planBuilder.internStringBytes(value));
        const plan = planBuilder.buildPlan(
            new Uint32Array([stringIndexes[0], stringIndexes[2]]),
            new Uint32Array([stringIndexes[1], stringIndexes[2]]),
        );
        const rowEncoded = encodePersistedTermLookupIndex([
            {expressionBytes: stringBytes[0], readingBytes: stringBytes[1], sequence: 10},
            {expressionBytes: stringBytes[2], readingBytes: null, sequence: 11},
        ]);
        const planEncoded = encodePersistedTermLookupIndexFromPreinternedPlan(
            plan,
            new Uint8Array([0, 1]),
            new Int32Array([10, 11]),
            2,
        );
        const validatedPlanEncoded = encodePersistedTermLookupIndexFromValidatedPreinternedPlan(
            plan,
            new Uint8Array([0, 1]),
            new Int32Array([10, 11]),
            2,
            1,
        );

        expect(planEncoded).toEqual(rowEncoded);
        expect(validatedPlanEncoded).toEqual(rowEncoded);
    });

    test('rejects malformed preinterned parser plans', () => {
        const plan = {
            stringLengths: new Uint16Array([3]),
            stringsBuffer: bytes('abc'),
            expressionIndexes: new Uint32Array([0]),
            readingIndexes: new Uint32Array([0]),
        };
        const encode = (value = plan) => encodePersistedTermLookupIndexFromPreinternedPlan(
            value,
            new Uint8Array([1]),
            new Int32Array([1]),
            1,
        );

        expect(() => encode({...plan, stringsBuffer: bytes('ab')})).toThrow(
            'Invalid preinterned term-record string arena',
        );
        expect(() => encode({...plan, expressionIndexes: new Uint32Array([1])})).toThrow(
            'Invalid preinterned term-record key reference',
        );
        expect(() => encodePersistedTermLookupIndexFromPreinternedPlan(
            plan,
            new Uint8Array(),
            new Int32Array([1]),
            1,
        )).toThrow('Invalid preinterned term-record plan for lookup index');
        expect(() => encodePersistedTermLookupIndexFromValidatedPreinternedPlan(
            plan,
            new Uint8Array([1]),
            new Int32Array([1]),
            1,
            2,
        )).toThrow('Invalid validated reading posting count');
    });

    test('round trips exact expression and reading lookups without decoding stored keys', () => {
        const index = createIndex([
            {expression: '食べる', reading: 'たべる', sequence: 10},
            {expression: '食べる', reading: 'たべる', sequence: 11},
            {expression: '飲む', reading: 'のむ'},
        ]);

        expect(findExactRows(index, bytes('食べる'), 'expression').sort((a, b) => a - b)).toEqual([0, 1]);
        expect(findExactRows(index, bytes('たべる'), 'reading').sort((a, b) => a - b)).toEqual([0, 1]);
        expect(findExactRows(index, bytes('ない'), 'expression')).toEqual([]);
        const expressionBytes = getPersistedTermKeyBytes(index, 2, 'expression');
        expect(expressionBytes).not.toBeNull();
        expect(decoder.decode(/** @type {Uint8Array} */ (expressionBytes))).toBe('飲む');
        expect(getPersistedTermKeyBytes(index, 3, 'expression')).toBeNull();
    });

    test('stores row-oriented lookup columns compactly as 16-bit values', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('食べる'), readingBytes: bytes('たべる'), sequence: 1},
            {expressionBytes: bytes('する'), readingBytes: null, sequence: null},
        ]);
        const containerHeader = new Uint32Array(encoded.buffer, encoded.byteOffset, 4);
        const baseHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16, 8);
        const derivedOffset = 16 + containerHeader[2];
        const derivedHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + derivedOffset, 8);
        const index = parsePersistedTermLookupIndex(encoded);
        const rowCount = baseHeader[0];
        const keyCount = baseHeader[1];
        const keyBytesLength = baseHeader[2];
        const sequenceKeyCount = baseHeader[4];
        const keySlotCount = derivedHeader[2];
        const sequenceSlotCount = derivedHeader[3];
        const readingPostingCount = derivedHeader[4];
        const sequencePostingCount = derivedHeader[6];
        /**
         * @param {number} value
         * @returns {number}
         */
        const align4 = (value) => (value + 3) & ~3;
        const compactU16Count =
            (keyCount + 1) +
            rowCount +
            (keyCount + 1) +
            readingPostingCount +
            sequenceSlotCount +
            sequenceKeyCount +
            (sequenceKeyCount + 1) +
            sequencePostingCount;

        expect(baseHeader[3]).toBe(7);
        expect(derivedHeader[7]).toBe(7);
        expect(encoded.byteLength).toBe(
            16 +
            32 + align4(keyBytesLength) + align4((keyCount + (rowCount * 3)) * 2) + (sequenceKeyCount * 4) +
            32 + align4((keySlotCount + keyCount + compactU16Count) * 2),
        );
        expect(index.expressionKeys).toBeInstanceOf(Uint16Array);
        expect(index.readingKeys).toBeInstanceOf(Uint16Array);
        expect(index.expressionPostingOffsets).toBeInstanceOf(Uint16Array);
        expect(index.expressionPostingRows).toBeInstanceOf(Uint16Array);
        expect(index.readingPostingOffsets).toBeInstanceOf(Uint16Array);
        expect(index.readingPostingRows).toBeInstanceOf(Uint16Array);
        expect(index.sequenceHeads).toBeInstanceOf(Uint16Array);
        expect(index.sequenceNext).toBeInstanceOf(Uint16Array);
        expect(index.sequenceKeys).toBeInstanceOf(Int32Array);
        expect(index.sequencePostingOffsets).toBeInstanceOf(Uint16Array);
        expect(index.sequencePostingRows).toBeInstanceOf(Uint16Array);
        expect(index.readingKeys[1]).toBe(0xffff);
        expect(getPersistedTermSequence(index, 0)).toBe(1);
        expect(getPersistedTermSequence(index, 1)).toBeNull();
        expect(index.sequenceRowKeys).toEqual(new Uint16Array([0, 0xffff]));
    });

    test('omits sequence keys and postings when every row has no sequence', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: null},
            {expressionBytes: bytes('beta'), readingBytes: null, sequence: null},
        ]);
        const containerHeader = new Uint32Array(encoded.buffer, encoded.byteOffset, 4);
        const baseHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16, 8);
        const derivedHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16 + containerHeader[2], 8);
        const index = parsePersistedTermLookupIndex(encoded);

        expect(baseHeader[4]).toBe(0);
        expect(derivedHeader[6]).toBe(0);
        expect(index.sequenceKeys).toHaveLength(0);
        expect(index.sequenceNext).toHaveLength(0);
        expect(index.sequencePostingOffsets).toEqual(new Uint16Array([0]));
        expect(index.sequencePostingRows).toHaveLength(0);
        expect(findSequenceRows(index, 0)).toEqual([]);
    });

    test('round trips a full production-sized 30,000-row lookup chunk', () => {
        const rowCount = 30_000;
        const plan = {
            stringLengths: new Uint16Array([1]),
            stringOffsets: new Uint32Array([0]),
            stringHashes: new Uint32Array([0xe40c292c]),
            stringsBuffer: bytes('a'),
            expressionIndexes: new Uint32Array(rowCount),
            readingIndexes: new Uint32Array(rowCount),
        };
        const encoded = encodePersistedTermLookupIndexFromPreinternedPlan(
            plan,
            new Uint8Array(rowCount).fill(1),
            new Int32Array(rowCount).fill(-1),
            rowCount,
        );
        const index = parsePersistedTermLookupIndex(encoded);

        expect(index.expressionPostingOffsets).toEqual(new Uint16Array([0, rowCount]));
        expect(index.expressionPostingRows[0]).toBe(0);
        expect(index.expressionPostingRows[rowCount - 1]).toBe(rowCount - 1);
        expect(findExactRows(index, bytes('a'), 'expression')).toHaveLength(rowCount);
    });

    test('rejects row counts that collide with the compact null sentinel', () => {
        const plan = {
            stringLengths: new Uint16Array([1]),
            stringsBuffer: bytes('a'),
            expressionIndexes: new Uint32Array([0]),
            readingIndexes: new Uint32Array([0]),
        };

        expect(() => encodePersistedTermLookupIndexFromPreinternedPlan(
            plan,
            new Uint8Array([1]),
            new Int32Array([-1]),
            0xffff,
        )).toThrow('Term lookup index has too many rows for one chunk');
    });

    test('appends expression and reading matches with one row offset', () => {
        const index = createIndex([
            {expression: 'する', reading: null},
            {expression: '為る', reading: 'する'},
            {expression: '別', reading: 'べつ'},
        ]);
        const expression = [1];
        const reading = [2];

        appendExactRowMatches(index, bytes('する'), expression, reading, 100);

        expect(expression).toEqual([1, 100]);
        expect(reading).toEqual([2, 101]);
    });

    test('omits expression-equal readings from the reading index', () => {
        const index = createIndex([
            // Import normalization represents reading === expression as null.
            {expression: 'する', reading: null},
            {expression: '為る', reading: 'する'},
        ]);

        expect(findExactRows(index, bytes('する'), 'expression')).toEqual([0]);
        expect(findExactRows(index, bytes('する'), 'reading')).toEqual([1]);
        expect(getPersistedTermKeyBytes(index, 0, 'reading')).toBeNull();
    });

    test('retains duplicate postings and finds sequences', () => {
        const index = createIndex([
            {expression: '同じ', reading: 'おなじ', sequence: 42},
            {expression: '同じ', reading: 'おなじ', sequence: 42},
            {expression: '別', reading: 'べつ', sequence: 7},
        ]);

        expect(findExactRows(index, bytes('同じ'), 'expression').sort((a, b) => a - b)).toEqual([0, 1]);
        expect(findExactRows(index, bytes('おなじ'), 'reading').sort((a, b) => a - b)).toEqual([0, 1]);
        expect(findSequenceRows(index, 42)).toEqual([1, 0]);
        expect(findSequenceRows(index, 7)).toEqual([2]);
        expect(findSequenceRows(index, -1)).toEqual([]);
        expect(findSequenceRows(index, 1.5)).toEqual([]);
    });

    test('rebuilds equivalent derived postings from the authoritative base', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('同じ'), readingBytes: bytes('おなじ'), sequence: 42},
            {expressionBytes: bytes('同じ'), readingBytes: bytes('おなじ'), sequence: 42},
            {expressionBytes: bytes('別'), readingBytes: null, sequence: null},
        ]);
        const {base, derived} = splitPersistedTermLookupIndex(encoded);
        const rebuilt = rebuildPersistedTermLookupIndexFromBase(base);
        const rebuiltSections = splitPersistedTermLookupIndex(rebuilt);
        const index = parsePersistedTermLookupIndex(rebuilt);

        expect(rebuiltSections.base).toStrictEqual(base);
        expect(rebuiltSections.derived).toStrictEqual(derived);
        expect(findExactRows(index, bytes('同じ'), 'expression')).toEqual([0, 1]);
        expect(findSequenceRows(index, 42)).toEqual([1, 0]);
    });

    test('rejects authoritative base corruption without consulting derived postings', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: bytes('あるふぁ'), sequence: 1},
        ]);
        const {base} = splitPersistedTermLookupIndex(encoded);
        const corruptBase = new Uint8Array(base);
        const baseHeader = new Uint32Array(corruptBase.buffer, corruptBase.byteOffset, 8);
        const keyLengthsOffset = 32 + ((baseHeader[2] + 3) & ~3);
        new DataView(corruptBase.buffer).setUint16(keyLengthsOffset, 0, true);

        expect(() => rebuildPersistedTermLookupIndexFromBase(corruptBase)).toThrow(
            'Invalid persisted term lookup key boundary',
        );
    });

    test('uses dense chained hash tables without losing collision matches', () => {
        const rows = Array.from({length: 10}, (_, index) => ({
            expressionBytes: bytes(`expression-${index}`),
            readingBytes: bytes(`reading-${index}`),
            sequence: index,
        }));
        const encoded = encodePersistedTermLookupIndex(rows);
        const containerHeader = new Uint32Array(encoded.buffer, encoded.byteOffset, 4);
        const baseHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16, 8);
        const derivedHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16 + containerHeader[2], 8);
        const index = parsePersistedTermLookupIndex(encoded);

        expect(derivedHeader[2]).toBeLessThan(baseHeader[1]);
        expect(derivedHeader[3]).toBeLessThan(baseHeader[0]);
        for (let row = 0; row < rows.length; ++row) {
            expect(findExactRows(index, rows[row].expressionBytes, 'expression')).toEqual([row]);
            expect(findExactRows(index, rows[row].readingBytes, 'reading')).toEqual([row]);
            expect(findSequenceRows(index, row)).toEqual([row]);
        }
        expect(findExactRows(index, bytes('missing'), 'expression')).toEqual([]);
        expect(findSequenceRows(index, rows.length)).toEqual([]);
    });

    test('finds forward prefixes and Unicode suffixes at code point boundaries', () => {
        const index = createIndex([
            {expression: '食べる', reading: 'たべる'},
            {expression: '食べた', reading: 'たべた'},
            {expression: '旅😀', reading: 'たび'},
            {expression: '😀', reading: 'えがお'},
            {expression: '旅😺', reading: 'たびねこ'},
        ]);

        expect(index.forwardReady).toBe(false);
        expect(findPrefixRows(index, bytes('食べ'), 'expression')).toEqual(expect.arrayContaining([
            {row: 0, exact: false},
            {row: 1, exact: false},
        ]));
        expect(index.forwardReady).toBe(true);
        expect(findPrefixRows(index, bytes('たべる'), 'reading')).toEqual([{row: 0, exact: true}]);
        const combined = findPrefixRowMatches(index, bytes('食べ'));
        expect(combined.expression).toEqual(expect.arrayContaining([
            {row: 0, exact: false},
            {row: 1, exact: false},
        ]));
        expect(combined.reading).toEqual([]);
        expect(index.reverseReady).toBe(false);
        expect(findPrefixRows(index, bytes('😀'), 'expression', true).sort((a, b) => a.row - b.row)).toEqual([
            {row: 2, exact: false},
            {row: 3, exact: true},
        ]);
        expect(index.reverseReady).toBe(true);
        expect(findPrefixRows(index, bytes('不存在'), 'expression')).toEqual([]);
        expect(findPrefixRows(index, new Uint8Array(), 'expression')).toEqual([]);
        expect(findPrefixRowMatches(index, new Uint8Array())).toEqual({expression: [], reading: []});
    });

    test('keeps complete prefix and suffix order through long shared byte runs', () => {
        const values = ['共通😀', '終端😺', '\0', 'é', 'é', '𠮷'];
        for (let i = 63; i >= 0; --i) {
            values.push(
                `共通😀${i.toString(16).padStart(2, '0')}終端😺`,
                `共通😀${i.toString(16).padStart(2, '0')}`,
                `${i.toString(16).padStart(2, '0')}終端😺`,
            );
        }
        const rows = values.flatMap((expression, i) => [
            {expression, reading: values[(i + 7) % values.length]},
            {expression, reading: i % 2 === 0 ? expression : null},
        ]);
        const index = createIndex(rows);
        /**
         * @param {string} a
         * @param {string} b
         * @param {boolean} reverse
         * @returns {number}
         */
        const compare = (a, b, reverse) => {
            const aa = [...bytes(a)];
            const bb = [...bytes(b)];
            if (reverse) {
                aa.reverse();
                bb.reverse();
            }
            for (let i = 0; i < Math.min(aa.length, bb.length); ++i) {
                if (aa[i] !== bb[i]) { return aa[i] - bb[i]; }
            }
            return aa.length - bb.length;
        };
        for (const reverse of [false, true]) {
            const queries = new Set(['', '不存在', ...values]);
            for (const value of values) {
                const points = [...value];
                for (let i = 1; i < points.length; ++i) {
                    queries.add((reverse ? points.slice(-i) : points.slice(0, i)).join(''));
                }
            }
            for (const query of queries) {
                for (const field of /** @type {const} */ (['expression', 'reading'])) {
                    const expected = rows.map((row, id) => ({id, value: row[field]}))
                        .filter(({value}) => query.length > 0 && value !== null && (reverse ? value.endsWith(query) : value.startsWith(query)))
                        .sort((a, b) => compare(a.value ?? '', b.value ?? '', reverse) || a.id - b.id)
                        .map(({id, value}) => ({row: id, exact: value === query}));
                    expect(findPrefixRows(index, bytes(query), field, reverse)).toEqual(expected);
                }
            }
            const actual = reverse ? index.keyReverseOrder : index.keyOrder;
            const expected = Array.from({length: index.keyOffsets.length - 1}, (_, key) => key)
                .sort((a, b) => compare(
                    decoder.decode(index.keyBytes.subarray(index.keyOffsets[a], index.keyOffsets[a + 1])),
                    decoder.decode(index.keyBytes.subarray(index.keyOffsets[b], index.keyOffsets[b + 1])),
                    reverse,
                ));
            expect(actual).toEqual(Uint16Array.from(expected));
        }
        expect(() => createIndex([{expression: ''}])).toThrow('Invalid term lookup index string length');
    });

    test('sorts shared ranges at the small-group threshold', () => {
        for (const size of [1, 16, 17, 32]) {
            const values = Array.from({length: size}, (_, i) => `共通${String.fromCharCode(33 + size - i)}終端`);
            const index = createIndex(values.map((expression) => ({expression})));
            const expected = values.map((_, row) => ({row, exact: false})).reverse();
            expect(findPrefixRows(index, bytes('共通'), 'expression')).toEqual(expected);
            expect(findPrefixRows(index, bytes('終端'), 'expression', true)).toEqual(expected);
        }
    });

    test('rejects truncated and malformed payloads', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('食べる'), readingBytes: bytes('たべる'), sequence: 1},
        ]);
        const truncated = encoded.slice(0, encoded.byteLength - 1);
        const malformed = new Uint8Array(encoded);
        new Uint32Array(malformed.buffer, malformed.byteOffset, 4)[2] = 3;

        expect(() => parsePersistedTermLookupIndex(truncated)).toThrow('Invalid persisted term lookup index container');
        expect(() => parsePersistedTermLookupIndex(malformed)).toThrow('Invalid persisted term lookup index container');
    });

    test('rejects corrupt persisted key hash references and cycles', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: bytes('あるふぁ'), sequence: 1},
            {expressionBytes: bytes('beta'), readingBytes: bytes('べーた'), sequence: 2},
        ]);
        const containerHeader = new Uint32Array(encoded.buffer, encoded.byteOffset, 4);
        const baseHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16, 8);
        const derivedOffset = 16 + containerHeader[2];
        const derivedHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + derivedOffset, 8);
        const keyCount = baseHeader[1];
        const keySlotCount = derivedHeader[2];
        const keyHeadsOffset = derivedOffset + 32;
        const keyNextOffset = keyHeadsOffset + (keySlotCount * 2);

        const invalidReference = new Uint8Array(encoded);
        new DataView(invalidReference.buffer).setUint16(keyHeadsOffset, keyCount, true);
        expect(() => parsePersistedTermLookupIndex(invalidReference)).toThrow(
            'Invalid persisted 16-bit term lookup reference',
        );
        expect(() => parseChecksummedPersistedTermLookupIndex(invalidReference)).toThrow(
            'Invalid persisted 16-bit term lookup reference',
        );

        const cyclic = new Uint8Array(encoded);
        const cyclicView = new DataView(cyclic.buffer);
        let head = 0xffff;
        for (let slot = 0; slot < keySlotCount && head === 0xffff; ++slot) {
            head = cyclicView.getUint16(keyHeadsOffset + (slot * 2), true);
        }
        cyclicView.setUint16(keyNextOffset + (head * 2), head, true);
        expect(() => parsePersistedTermLookupIndex(cyclic)).toThrow(
            'Cyclic or duplicated persisted term lookup hash chain',
        );
        expect(() => parseChecksummedPersistedTermLookupIndex(cyclic)).toThrow(
            'Cyclic or duplicated persisted term lookup hash chain',
        );
    });

    test('rejects lookup keys assigned to the wrong hash bucket', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: null},
            {expressionBytes: bytes('beta'), readingBytes: null, sequence: null},
            {expressionBytes: bytes('gamma'), readingBytes: null, sequence: null},
            {expressionBytes: bytes('delta'), readingBytes: null, sequence: null},
            {expressionBytes: bytes('epsilon'), readingBytes: null, sequence: null},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        const sourceSlot = index.keyHeads.findIndex((value) => value !== 0xffff);
        const targetSlot = (sourceSlot + 1) & (index.keyHeads.length - 1);
        const key = index.keyHeads[sourceSlot];
        index.keyHeads[sourceSlot] = index.keyNext[key];
        index.keyNext[key] = index.keyHeads[targetSlot];
        index.keyHeads[targetSlot] = key;

        expect(() => parsePersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted term lookup hash bucket',
        );
    });

    test('rejects corrupt compact key lengths', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: bytes('あるふぁ'), sequence: null},
        ]);
        const baseHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16, 8);
        const alignedKeyBytesLength = (baseHeader[2] + 3) & ~3;
        const keyLengthsOffset = 16 + 32 + alignedKeyBytesLength;
        const zeroLength = new Uint8Array(encoded);
        new DataView(zeroLength.buffer).setUint16(keyLengthsOffset, 0, true);
        expect(() => parsePersistedTermLookupIndex(zeroLength)).toThrow(
            'Invalid persisted term lookup key boundary',
        );

        const incompleteArena = new Uint8Array(encoded);
        const incompleteView = new DataView(incompleteArena.buffer);
        incompleteView.setUint16(
            keyLengthsOffset,
            incompleteView.getUint16(keyLengthsOffset, true) - 1,
            true,
        );
        expect(() => parseChecksummedPersistedTermLookupIndex(incompleteArena)).toThrow(
            'Invalid persisted term lookup key arena',
        );
    });

    test('rejects postings assigned to a different key', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: bytes('あるふぁ'), sequence: null},
            {expressionBytes: bytes('beta'), readingBytes: bytes('べーた'), sequence: null},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        const firstRow = index.expressionPostingRows[0];
        const secondRow = index.expressionPostingRows[1];
        index.expressionPostingRows[0] = secondRow;
        index.expressionPostingRows[1] = secondRow;

        expect(() => parsePersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted term lookup posting row',
        );
        expect(firstRow).not.toBe(secondRow);
    });

    test('rejects duplicate reading postings while reconstructing row ownership', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: bytes('あるふぁ'), sequence: null},
            {expressionBytes: bytes('beta'), readingBytes: bytes('べーた'), sequence: null},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        index.readingPostingRows[1] = index.readingPostingRows[0];

        expect(() => parseChecksummedPersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted term lookup posting row',
        );
    });

    test.each(/** @type {const} */ (['expressionPostingOffsets', 'readingPostingOffsets']))(
        'rejects a range past the posting table in %s',
        (column) => {
            const encoded = encodePersistedTermLookupIndex([
                {expressionBytes: bytes('alpha'), readingBytes: bytes('あるふぁ'), sequence: null},
                {expressionBytes: bytes('beta'), readingBytes: bytes('べーた'), sequence: null},
            ]);
            const index = parsePersistedTermLookupIndex(encoded);
            const offsets = index[column];
            offsets[1] = offsets[offsets.length - 1] + 1;

            expect(() => parseChecksummedPersistedTermLookupIndex(encoded)).toThrow(
                'Invalid persisted term lookup posting order',
            );
        },
    );

    test.each([
        ['readingKeys', 'Incomplete persisted term lookup posting rows'],
        ['sequenceRowKeys', 'Incomplete persisted sequence lookup postings'],
    ])('rejects an extra optional row key in %s', (column, message) => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: bytes('あるふぁ'), sequence: 42},
            {expressionBytes: bytes('beta'), readingBytes: null, sequence: null},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        index[column === 'readingKeys' ? 'readingKeys' : 'sequenceRowKeys'][1] = 0;

        expect(() => parseChecksummedPersistedTermLookupIndex(encoded)).toThrow(message);
    });

    test('rejects out-of-range posting rows through semantic validation', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: null},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        index.expressionPostingRows[0] = index.expressionKeys.length;

        expect(() => parsePersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted term lookup posting row',
        );
    });

    test('rejects sequence rows assigned to the wrong hash bucket', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: 42},
            {expressionBytes: bytes('beta'), readingBytes: null, sequence: 3},
            {expressionBytes: bytes('gamma'), readingBytes: null, sequence: 7},
            {expressionBytes: bytes('delta'), readingBytes: null, sequence: 19},
            {expressionBytes: bytes('epsilon'), readingBytes: null, sequence: 11},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        const sourceSlot = index.sequenceHeads.findIndex((value) => value !== 0xffff);
        const targetSlot = (sourceSlot + 1) & (index.sequenceHeads.length - 1);
        const row = index.sequenceHeads[sourceSlot];
        index.sequenceHeads[sourceSlot] = index.sequenceNext[row];
        index.sequenceNext[row] = index.sequenceHeads[targetSlot];
        index.sequenceHeads[targetSlot] = row;

        expect(() => parsePersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted sequence lookup hash chain',
        );
    });

    test('rejects out-of-range sequence chain references during fused validation', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: 42},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        const slot = index.sequenceHeads.findIndex((value) => value !== 0xffff);
        index.sequenceHeads[slot] = index.sequenceKeys.length;

        expect(() => parseChecksummedPersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted 16-bit term lookup reference',
        );
    });

    test('rejects duplicate persisted sequence keys', () => {
        const encoded = encodePersistedTermLookupIndex(
            Array.from({length: 9}, (_, sequence) => ({
                expressionBytes: bytes(`expression-${sequence}`),
                readingBytes: null,
                sequence,
            })),
        );
        const index = parsePersistedTermLookupIndex(encoded);
        const head = index.sequenceHeads.find((key) => key !== 0xffff && index.sequenceNext[key] !== 0xffff);
        expect(head).toBeDefined();
        if (typeof head === 'undefined') { throw new Error('Expected a colliding sequence hash chain'); }
        const duplicate = index.sequenceNext[head];
        index.sequenceKeys[duplicate] = index.sequenceKeys[head];

        expect(() => parsePersistedTermLookupIndex(encoded)).toThrow(
            'Duplicate persisted sequence lookup key',
        );
    });

    test('rejects empty sequence posting lists', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: 1},
            {expressionBytes: bytes('beta'), readingBytes: null, sequence: 2},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        index.sequencePostingOffsets[1] = 0;

        expect(() => parsePersistedTermLookupIndex(encoded)).toThrow(
            'Incomplete persisted sequence lookup postings',
        );
    });

    test('rejects sequence posting offsets past the posting table', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: 1},
            {expressionBytes: bytes('beta'), readingBytes: null, sequence: 2},
        ]);
        const index = parsePersistedTermLookupIndex(encoded);
        index.sequencePostingOffsets[1] = index.sequencePostingRows.length + 1;

        expect(() => parsePersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted term lookup posting order',
        );
        expect(() => parseChecksummedPersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted term lookup posting order',
        );
    });

    test('rejects duplicate and out-of-range sequence posting rows', () => {
        const duplicate = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: 1},
            {expressionBytes: bytes('beta'), readingBytes: null, sequence: 2},
        ]);
        const duplicateIndex = parsePersistedTermLookupIndex(duplicate);
        duplicateIndex.sequencePostingRows[1] = duplicateIndex.sequencePostingRows[0];
        expect(() => parseChecksummedPersistedTermLookupIndex(duplicate)).toThrow(
            'Invalid persisted sequence lookup posting row',
        );

        const outOfRange = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: 1},
        ]);
        const outOfRangeIndex = parsePersistedTermLookupIndex(outOfRange);
        outOfRangeIndex.sequencePostingRows[0] = outOfRangeIndex.expressionKeys.length;
        expect(() => parsePersistedTermLookupIndex(outOfRange)).toThrow(
            'Invalid persisted sequence lookup posting row',
        );
    });

    test('rejects malformed persisted sequence dimensions', () => {
        const encoded = encodePersistedTermLookupIndex([
            {expressionBytes: bytes('alpha'), readingBytes: null, sequence: 1},
        ]);
        new Uint32Array(encoded.buffer, encoded.byteOffset, 16)[8] = 2;

        expect(() => parsePersistedTermLookupIndex(encoded)).toThrow(
            'Invalid persisted term lookup index dimensions',
        );
    });
});


describe('wide persisted term sequences', () => {
    const wideSequences = [0x80000000, 0x100000001, 2 ** 40, Number.MAX_SAFE_INTEGER];

    test.each([Number.NaN, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
        'rejects corrupted Float64 sequence keys: %s',
        (invalid) => {
            const encoded = encodePersistedTermLookupIndex([
                {expressionBytes: bytes('zero'), readingBytes: null, sequence: 0},
                {expressionBytes: bytes('wide'), readingBytes: null, sequence: 2 ** 40},
            ]);
            const parsed = parsePersistedTermLookupIndex(encoded);
            parsed.sequenceKeys[0] = invalid;
            expect(() => parsePersistedTermLookupIndex(encoded)).toThrow();
            const {base} = splitPersistedTermLookupIndex(encoded);
            expect(() => rebuildPersistedTermLookupIndexFromBase(base)).toThrow();
        },
    );

    test('round-trips and indexes safe integers beyond int32', () => {
        const encoded = encodePersistedTermLookupIndex(wideSequences.map((sequence, index) => ({
            expressionBytes: bytes(`wide-${String(index)}`),
            readingBytes: null,
            sequence,
        })));
        expect(new Uint32Array(encoded.buffer, encoded.byteOffset, 4)[1]).toBe(8);

        const index = parsePersistedTermLookupIndex(encoded);
        expect(index.sequenceKeys).toBeInstanceOf(Float64Array);
        for (let row = 0; row < wideSequences.length; ++row) {
            expect(getPersistedTermSequence(index, row)).toBe(wideSequences[row]);
            expect(findSequenceRows(index, wideSequences[row])).toEqual([row]);
        }
    });

    test('keeps sequences with identical low 32 bits distinct', () => {
        const sequences = [1, 0x100000001, 0x200000001];
        const index = createIndex(sequences.map((sequence, index) => ({
            expression: `collision-${String(index)}`,
            sequence,
        })));
        for (let row = 0; row < sequences.length; ++row) {
            expect(findSequenceRows(index, sequences[row])).toEqual([row]);
        }
    });

    test('rebuilds wide derived postings without changing the authoritative base', () => {
        const encoded = encodePersistedTermLookupIndex(wideSequences.map((sequence, index) => ({
            expressionBytes: bytes(`repair-${String(index)}`),
            readingBytes: null,
            sequence,
        })));
        const {base, derived} = splitPersistedTermLookupIndex(encoded);
        const rebuilt = splitPersistedTermLookupIndex(rebuildPersistedTermLookupIndexFromBase(base));

        expect(rebuilt.base).toStrictEqual(base);
        expect(rebuilt.derived).toStrictEqual(derived);
    });

    test('parses wide indexes from four-byte-aligned views', () => {
        const encoded = encodePersistedTermLookupIndex([{
            expressionBytes: bytes('misaligned'),
            readingBytes: null,
            sequence: 2 ** 40,
        }]);
        const holder = new Uint8Array(encoded.byteLength + 4);
        holder.set(encoded, 4);
        const index = parsePersistedTermLookupIndex(holder.subarray(4));

        expect(getPersistedTermSequence(index, 0)).toBe(2 ** 40);
        expect(findSequenceRows(index, 2 ** 40)).toEqual([0]);
    });

    test.each([1.5, Number.MAX_SAFE_INTEGER + 1])(
        'rejects an unrepresentable sequence %s rather than truncating it',
        (sequence) => {
            expect(() => encodePersistedTermLookupIndex([{
                expressionBytes: bytes('invalid'),
                readingBytes: null,
                sequence,
            }])).toThrow(RangeError);
        },
    );
});


test('prefix ID appending preserves prior results, offsets, duplicates and query isolation', () => {
    const index = createIndex([
        {expression: '食べる', reading: 'たべる'},
        {expression: '食べ物', reading: 'たべもの'},
        {expression: '食べる', reading: 'たべる'},
    ]);
    const expression = [{id: 99, exact: true}];
    const reading = [{id: 98, exact: false}];
    appendPrefixIdMatches(index, bytes('食べ'), expression, reading, 65536);
    expect(expression).toEqual([
        {id: 99, exact: true},
        {id: 65536, exact: false},
        {id: 65538, exact: false},
        {id: 65537, exact: false},
    ]);
    expect(reading).toEqual([{id: 98, exact: false}]);
    appendPrefixIdMatches(index, bytes(''), expression, reading, 65536);
    appendPrefixIdMatches(index, bytes('missing'), expression, reading, 65536);
    expect(expression).toHaveLength(4);
    appendPrefixIdMatches(index, bytes('たべる'), expression, reading, 70000);
    expect(reading).toEqual([
        {id: 98, exact: false},
        {id: 70000, exact: true},
        {id: 70002, exact: true},
    ]);
});

describe('compact v9 persisted term lookup index', () => {
    test('omits uniform sequence tables while preserving lookup semantics', () => {
        const rows = Array.from({length: 80}, (_, row) => ({
            expressionBytes: bytes(`expr-${String(row)}`),
            readingBytes: row % 2 === 0 ? null : bytes(`read-${String(row)}`),
            sequence: 0,
        }));
        const encoded = encodePersistedTermLookupIndex(rows);
        const container = new Uint32Array(encoded.buffer, encoded.byteOffset, 4);
        expect(container[1]).toBe(9);
        const index = parsePersistedTermLookupIndex(encoded);
        expect(index.uniformSequence).toBe(0);
        expect(index.sequenceRowKeys.length).toBe(0);
        expect(index.sequencePostingRows.length).toBe(0);
        expect(getPersistedTermSequence(index, 0)).toBe(0);
        expect(getPersistedTermSequence(index, 79)).toBe(0);
        expect(findSequenceRows(index, 0)).toEqual(Array.from({length: 80}, (_, i) => 79 - i));
        expect(findSequenceRows(index, 1)).toEqual([]);
        expect(findExactRows(index, bytes('expr-42'), 'expression')).toEqual([42]);
        expect(findExactRows(index, bytes('read-41'), 'reading')).toEqual([41]);
        const {base, derived} = splitPersistedTermLookupIndex(encoded);
        const rebuilt = splitPersistedTermLookupIndex(rebuildPersistedTermLookupIndexFromBase(base));
        expect(rebuilt.base).toStrictEqual(base);
        expect(rebuilt.derived).toStrictEqual(derived);
    });

    test('supports uniform null sequences and rejects invalid v9 header flags', () => {
        const rows = Array.from({length: 80}, (_, row) => ({
            expressionBytes: bytes(`nullseq-${String(row)}`),
            readingBytes: null,
            sequence: null,
        }));
        const encoded = encodePersistedTermLookupIndex(rows);
        const index = parsePersistedTermLookupIndex(encoded);
        expect(index.uniformSequence).toBe(-1);
        expect(index.noReadings).toBe(true);
        expect(index.readingKeys.length).toBe(0);
        expect(index.readingPostingOffsets.length).toBe(0);
        expect(getPersistedTermSequence(index, 5)).toBeNull();
        expect(getPersistedTermKeyBytes(index, 5, 'reading')).toBeNull();
        expect(findExactRows(index, bytes('nullseq-5'), 'expression')).toEqual([5]);
        expect(findExactRows(index, bytes('nullseq-5'), 'reading')).toEqual([]);
        expect(findSequenceRows(index, 0)).toEqual([]);
        const {base, derived} = splitPersistedTermLookupIndex(encoded);
        const rebuilt = splitPersistedTermLookupIndex(rebuildPersistedTermLookupIndexFromBase(base));
        expect(rebuilt.base).toStrictEqual(base);
        expect(rebuilt.derived).toStrictEqual(derived);

        const badFlags = new Uint8Array(encoded);
        new DataView(badFlags.buffer).setUint32(16 + 24, 0x80, true);
        expect(() => parsePersistedTermLookupIndex(badFlags)).toThrow('Invalid persisted term lookup index dimensions');
    });

    test('encodes u8 key lengths, LZ4 keys, and omitted derived tables with full round-trip and exact-only lookup', () => {
        const rows = Array.from({length: 600}, (_, row) => ({
            expressionBytes: bytes(`character-entry-namespace-${String(row % 300).padStart(4, '0')}`),
            readingBytes: row % 3 === 0 ? null : bytes(`reading-entry-namespace-${String(row).padStart(4, '0')}`),
            sequence: row % 5 === 0 ? null : 1000 + (row % 200),
        }));
        const encoded = encodePersistedTermLookupIndex(rows);
        const container = new Uint32Array(encoded.buffer, encoded.byteOffset, 4);
        const baseHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16, 8);
        expect(container[1]).toBe(9);
        expect(container[3]).toBe(0);
        expect((baseHeader[6] & 8) !== 0).toBe(true);
        expect((baseHeader[6] & 16) !== 0).toBe(true);
        expect((baseHeader[6] & 32) !== 0).toBe(true);
        expect(baseHeader[7]).toBeGreaterThan(0);
        expect(baseHeader[7]).toBeLessThan(baseHeader[2]);

        const fullIndex = parsePersistedTermLookupIndex(encoded);
        expect(findExactRows(fullIndex, bytes('character-entry-namespace-0042'), 'expression')).toEqual([42, 342]);
        expect(findExactRows(fullIndex, bytes('reading-entry-namespace-0041'), 'reading')).toEqual([41]);
        expect(findSequenceRows(fullIndex, 1042)).toEqual([442, 242, 42]);
        expect(getPersistedTermSequence(fullIndex, 42)).toBe(1042);
        expect(getPersistedTermSequence(fullIndex, 5)).toBeNull();
        expect(getPersistedTermKeyBytes(fullIndex, 42, 'expression')).toStrictEqual(bytes('character-entry-namespace-0042'));

        const {base, derived} = splitPersistedTermLookupIndex(encoded);
        expect(derived.byteLength).toBe(0);
        const filter = buildTermLookupFilterFromBase(base);
        expect(filter).not.toBeNull();
        expect(termLookupFilterMayContain(/** @type {Uint32Array} */ (filter), hashTermLookupKeyBytes(bytes('character-entry-namespace-0042')))).toBe(true);

        const rebuilt = splitPersistedTermLookupIndex(rebuildPersistedTermLookupIndexFromBase(base));
        expect(rebuilt.base).toStrictEqual(base);
        expect(rebuilt.derived.byteLength).toBe(0);

        // Single-query exact-only lookup
        const q1 = bytes('character-entry-namespace-0042');
        const q1Hash = hashTermLookupKeyBytes(q1);
        const exact1 = parseChecksummedPersistedTermLookupIndex(encoded, null, null, [{bytes: q1, hash: q1Hash}]);
        /** @type {number[]} */
        const exprOut = [];
        /** @type {number[]} */
        const readOut = [];
        appendExactRowMatches(exact1, q1, exprOut, readOut, 1000, q1Hash);
        expect(exprOut).toEqual([1042, 1342]);
        expect(readOut).toEqual([]);
        expect(getPersistedTermKeyBytes(exact1, 42, 'expression')).toStrictEqual(q1);
        expect(getPersistedTermSequence(exact1, 42)).toBe(1042);

        // Multi-query + miss exact-only lookup
        const q2 = bytes('reading-entry-namespace-0041');
        const q2Hash = hashTermLookupKeyBytes(q2);
        const qMiss = bytes('missing-key');
        const qMissHash = hashTermLookupKeyBytes(qMiss);
        const exactMulti = parseChecksummedPersistedTermLookupIndex(encoded, null, null, [
            {bytes: q1, hash: q1Hash},
            {bytes: q2, hash: q2Hash},
            {bytes: qMiss, hash: qMissHash},
        ]);
        expect(findExactRows(exactMulti, q1, 'expression', q1Hash)).toEqual([42, 342]);
        expect(findExactRows(exactMulti, q2, 'reading', q2Hash)).toEqual([41]);
        expect(findExactRows(exactMulti, qMiss, 'expression', qMissHash)).toEqual([]);

        // Corrupt LZ4 payload is rejected
        const corruptLz4 = new Uint8Array(encoded);
        corruptLz4[48] ^= 0xff;
        corruptLz4[49] ^= 0xff;
        expect(() => parsePersistedTermLookupIndex(corruptLz4)).toThrow();
    });

    test('round-trips v9 LZ4 base columns including descending reading-key delta -1 without sentinel collision', () => {
        const rows = [];
        for (let i = 0; i < 640; ++i) {
            // Descending readings exercise cur === prev - 1 (mod-65535 bijection, never colliding with 0xFFFF).
            const exprIdx = i % 320;
            const readIdx = i % 5 === 0 ? -1 : ((319 - (i % 320)) % 320);
            rows.push({
                expressionBytes: bytes(`entry-expr-key-${String(exprIdx).padStart(4, '0')}`),
                readingBytes: readIdx < 0 ? null : bytes(`entry-read-key-${String(readIdx).padStart(4, '0')}`),
                sequence: i % 4 === 0 ? null : 500 + (i % 64),
            });
        }
        const encoded = encodePersistedTermLookupIndex(rows);
        const baseHeader = new Uint32Array(encoded.buffer, encoded.byteOffset + 16, 8);
        expect((baseHeader[6] & 32) !== 0).toBe(true);
        expect((baseHeader[6] & 64) !== 0).toBe(true);

        const full = parsePersistedTermLookupIndex(encoded);
        for (let i = 0; i < rows.length; ++i) {
            expect(getPersistedTermKeyBytes(full, i, 'expression')).toStrictEqual(rows[i].expressionBytes);
            expect(getPersistedTermKeyBytes(full, i, 'reading')).toStrictEqual(rows[i].readingBytes);
            expect(getPersistedTermSequence(full, i)).toBe(rows[i].sequence);
        }
        const qRead = bytes('entry-read-key-0318');
        const qReadHash = hashTermLookupKeyBytes(qRead);
        const exact = parseChecksummedPersistedTermLookupIndex(encoded, null, null, [{bytes: qRead, hash: qReadHash}]);
        expect(findExactRows(exact, qRead, 'reading', qReadHash)).toEqual(findExactRows(full, qRead, 'reading', qReadHash));

        const {base} = splitPersistedTermLookupIndex(encoded);
        const filter = buildTermLookupFilterFromBase(base);
        expect(filter).not.toBeNull();
        expect(termLookupFilterMayContain(/** @type {Uint32Array} */ (filter), qReadHash)).toBe(true);
        expect(splitPersistedTermLookupIndex(rebuildPersistedTermLookupIndexFromBase(base)).base).toStrictEqual(base);

        // Corrupt LZ4 base columns stream token rejected
        const corruptCols = new Uint8Array(encoded);
        const storedKeyLen = (baseHeader[6] & 16) !== 0 ? baseHeader[7] : baseHeader[2];
        const colsTokenOffset = 48 + Math.ceil(storedKeyLen / 4) * 4 + 4;
        corruptCols[colsTokenOffset] = 0xff;
        corruptCols[colsTokenOffset + 1] = 0xff;
        expect(() => parsePersistedTermLookupIndex(corruptCols)).toThrow();
    });
});
