/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {readFile} from 'node:fs/promises';
import {describe, expect, test} from 'vitest';
import {buildTermLookupFilterFromBase, buildTermLookupLeadByteMask, termLookupFilterMayContain, termLookupLeadByteMaskMayContain} from '../ext/js/dictionary/term-lookup-route.js';
import {compressTermContentZstd, decompressTermContentZstd, initializeTermContentZstd} from '../ext/js/dictionary/zstd-term-content.js';
import {createTermRecordPreinternedPlanBuilder} from '../ext/js/dictionary/term-record-preinterned-plan.js';
import {createNativeExactBaseQuerier} from '../ext/js/dictionary/term-lookup-native-validation.js';
import {
    V9_FLAG_DELTA_SEQUENCE_KEYS,
    V9_FLAG_OMIT_DERIVED,
    V9_FLAG_ZSTD_BASE_COLUMNS,
    V9_FLAG_ZSTD_KEYS,
    appendExactRowMatches,
    checkPredecodedSortedFcBucketMatch,
    encodeV9DeltaPlanes,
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
    inspectPersistedTermLookupSortedFcZstdJobs,
    parseChecksummedPersistedTermLookupIndex,
    parsePersistedTermLookupIndex,
    planSortedFcPairedBucketJobs,
    queryDecodedExactLookupIndex,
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

    test('lz4CompressLookupKeys handles >=65295-byte incompressible tails without RangeError', () => {
        // Compressible prefix followed by >65,295 bytes of pseudo-random ASCII
        // where exact /255 LZ4 extension-byte count exceeds >>> 8 by 1 byte.
        let seed = 0x12345678;
        const nextByte = () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return 0x21 + (seed % 94);
        };
        const rows = [{
            expressionBytes: bytes('ABCD'.repeat(67)),
            readingBytes: null,
            sequence: 0,
        }];
        for (let i = 1; i <= 599; ++i) {
            const key = new Uint8Array(110);
            for (let j = 0; j < key.length; ++j) { key[j] = nextByte(); }
            rows.push({expressionBytes: key, readingBytes: null, sequence: i});
        }
        const encoded = encodePersistedTermLookupIndex(rows);
        const parsed = parsePersistedTermLookupIndex(encoded);
        expect(getPersistedTermKeyBytes(parsed, 0, 'expression')).toStrictEqual(rows[0].expressionBytes);
        expect(getPersistedTermKeyBytes(parsed, 599, 'expression')).toStrictEqual(rows[599].expressionBytes);
    });

    test('rejects unaligned baseLength and missing derived section with validation Error rather than RangeError', () => {
        const valid = encodePersistedTermLookupIndex([{expressionBytes: bytes('alpha'), readingBytes: null, sequence: 1}]);
        const truncatedDerived = new Uint8Array(valid.slice(0, 16 + new Uint32Array(valid.buffer, valid.byteOffset, 4)[2]));
        const hdr = new Uint32Array(truncatedDerived.buffer, 0, 4);
        hdr[1] = 7; // format v7 requires derived section
        hdr[3] = 0; // derivedLength = 0
        expect(() => parsePersistedTermLookupIndex(truncatedDerived)).toThrow('Invalid persisted term lookup index dimensions');

        const unaligned = new Uint8Array(16 + 63);
        const uHdr = new Uint32Array(unaligned.buffer, 0, 4);
        uHdr[0] = new Uint32Array(valid.buffer, valid.byteOffset, 1)[0];
        uHdr[1] = 9;
        uHdr[2] = 63; // not 4-byte aligned
        uHdr[3] = 0;
        expect(() => parsePersistedTermLookupIndex(unaligned)).toThrow('Invalid persisted term lookup index container');
    });

    test('queryDecodedExactLookupIndex matches single, multi-query, long-key, and empty-query exact lookups', () => {
        const longKey = 'very_long_english_phrase_exceeding_sixty_four_bytes_in_length_for_mask_test_0123456789';
        const rows = [
            {expression: 'dictionary', reading: 'dict'},
            {expression: 'dictionaries', reading: 'dictionary'},
            {expression: 'cat', reading: null},
            {expression: longKey, reading: 'long_read'},
            {expression: '日本', reading: 'にほん'},
        ];
        const decoded = createIndex(rows);
        const makeQ = (/** @type {string} */ s) => {
            const b = bytes(s);
            return {bytes: b, hash: hashTermLookupKeyBytes(b)};
        };

        // Single query hit (matches row 0 expression and row 1 reading).
        const qSingle = [makeQ('dictionary')];
        const resSingle = queryDecodedExactLookupIndex(decoded, qSingle);
        expect(findExactRows(resSingle, qSingle[0].bytes, 'expression', qSingle[0].hash)).toEqual([0]);
        expect(findExactRows(resSingle, qSingle[0].bytes, 'reading', qSingle[0].hash)).toEqual([1]);

        // Multi-query (> 2 queries) including empty query, miss, short, multi-byte UTF-8, and >64-byte key.
        const multiTerms = ['', 'dictionary', 'cat', 'missing', longKey, 'にほん', 'long_read'];
        const qMulti = multiTerms.map(makeQ);
        const resMulti = queryDecodedExactLookupIndex(decoded, qMulti);
        for (const q of qMulti) {
            expect(findExactRows(resMulti, q.bytes, 'expression', q.hash)).toEqual(findExactRows(decoded, q.bytes, 'expression', q.hash));
            expect(findExactRows(resMulti, q.bytes, 'reading', q.hash)).toEqual(findExactRows(decoded, q.bytes, 'reading', q.hash));
        }
    });

    test('round-trips V9_FLAG_DELTA_SEQUENCE_KEYS encoded by WASM term-bank-parser', async () => {
        const wasmBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(wasmBytes);
        const wasm = /** @type {import('../ext/js/dictionary/term-bank-wasm-parser.js').TermBankWasmExports} */ (/** @type {unknown} */ (instance.exports));

        const rowCount = 1200;
        const planBuilder = createTermRecordPreinternedPlanBuilder(rowCount);
        const exprIdx = new Uint32Array(rowCount);
        const readIdx = new Uint32Array(rowCount);
        const sequences = new Int32Array(rowCount);
        const readingEquals = new Uint8Array(rowCount);
        for (let i = 0; i < rowCount; ++i) {
            const expr = `語${i}`;
            const read = i % 2 === 0 ? `ご${i}` : expr;
            const eBytes = bytes(expr);
            const rBytes = bytes(read);
            const eId = planBuilder.internStringBytes(eBytes);
            exprIdx[i] = eId;
            readIdx[i] = read === expr ? eId : planBuilder.internStringBytes(rBytes);
            readingEquals[i] = read === expr ? 1 : 0;
            // Monotonic step-10 sequence IDs with occasional negative jumps exercise
            // LZ4 base-column compression with signed 32-bit delta sequence keys.
            sequences[i] = i % 50 === 49 ? 500000 + i * 10 : 1000000 + Math.floor(i / 2) * 10;
        }
        const plan = planBuilder.buildPlan(exprIdx, readIdx);
        const keyCount = plan.stringLengths.length;

        wasm.wasm_reset_heap();
        const alloc = (/** @type {number} */ n) => wasm.wasm_alloc(n);
        const stringsPtr = alloc(plan.stringsBuffer.byteLength);
        const lengthsPtr = alloc(keyCount * 4);
        const offsetsPtr = alloc(keyCount * 4);
        const hashesPtr = alloc(keyCount * 4);
        const exprIdxPtr = alloc(rowCount * 4);
        const readIdxPtr = alloc(rowCount * 4);
        const readEqPtr = alloc(rowCount);
        const seqPtr = alloc(rowCount * 4);
        const seqKeysScratch = alloc(rowCount * 4);
        const seqRowScratch = alloc(rowCount * 2);
        const seqSlotsCount = 2048;
        const seqSlotsScratch = alloc(seqSlotsCount * 2);
        const outCap = 512 * 1024;
        const outPtr = alloc(outCap);

        const mem = wasm.memory.buffer;
        new Uint8Array(mem, stringsPtr, plan.stringsBuffer.byteLength).set(plan.stringsBuffer);
        new Uint16Array(mem, lengthsPtr, keyCount).set(plan.stringLengths);
        new Uint32Array(mem, offsetsPtr, keyCount).set(/** @type {Uint32Array} */ (plan.stringOffsets));
        new Uint32Array(mem, hashesPtr, keyCount).set(/** @type {Uint32Array} */ (plan.stringHashes));
        new Uint32Array(mem, exprIdxPtr, rowCount).set(plan.expressionIndexes);
        new Uint32Array(mem, readIdxPtr, rowCount).set(plan.readingIndexes);
        new Uint8Array(mem, readEqPtr, rowCount).set(readingEquals);
        new Int32Array(mem, seqPtr, rowCount).set(sequences);

        const encodedRowCount = (rowCount | 0xc0000000) >>> 0;
        const written = wasm.encode_term_lookup_index(
            stringsPtr,
            plan.stringsBuffer.byteLength,
            lengthsPtr,
            offsetsPtr,
            hashesPtr,
            keyCount,
            exprIdxPtr,
            readIdxPtr,
            readEqPtr,
            seqPtr,
            encodedRowCount,
            outPtr,
            outCap,
            seqKeysScratch,
            seqRowScratch,
            seqSlotsScratch,
            seqSlotsCount,
        );
        expect(written).toBeGreaterThan(48);
        const prepacked = new Uint8Array(new Uint8Array(wasm.memory.buffer, outPtr, written));
        const preDv = new DataView(prepacked.buffer, prepacked.byteOffset, 48);
        const baseFlags = preDv.getUint32(16 + 24, true);
        expect((baseFlags & V9_FLAG_DELTA_SEQUENCE_KEYS) !== 0).toBe(true);

        // Compress delta base columns with minimal valid LZ4 (matches offset 1/2/4) into a V9 container.
        const rawDeltaCols = prepacked.subarray(48);
        /** @type {number[]} */
        const out = [];
        let pos = 0;
        let anchor = 0;
        const rawLen = rawDeltaCols.byteLength;
        const emitSeq = (/** @type {number} */ litStart, /** @type {number} */ litLen, /** @type {number} */ matchOffset, /** @type {number} */ matchLen) => {
            const litTok = litLen >= 15 ? 15 : litLen;
            const matTok = matchLen === 0 ? 0 : (matchLen - 4 >= 15 ? 15 : matchLen - 4);
            out.push((litTok << 4) | matTok);
            if (litLen >= 15) {
                let rem = litLen - 15;
                while (rem >= 255) {
                    out.push(255);
                    rem -= 255;
                }
                out.push(rem);
            }
            for (let k = 0; k < litLen; ++k) { out.push(rawDeltaCols[litStart + k]); }
            if (matchLen > 0) {
                out.push(matchOffset & 0xff, (matchOffset >>> 8) & 0xff);
                if (matchLen - 4 >= 15) {
                    let rem = matchLen - 19;
                    while (rem >= 255) {
                        out.push(255);
                        rem -= 255;
                    }
                    out.push(rem);
                }
            }
        };
        while (pos + 12 < rawLen) {
            let bestOff = 0;
            let bestLen = 0;
            for (const off of [1, 2, 4]) {
                if (pos >= off && rawDeltaCols[pos] === rawDeltaCols[pos - off] && rawDeltaCols[pos + 1] === rawDeltaCols[pos + 1 - off] && rawDeltaCols[pos + 2] === rawDeltaCols[pos + 2 - off] && rawDeltaCols[pos + 3] === rawDeltaCols[pos + 3 - off]) {
                    let m = 4;
                    while (pos + m < rawLen - 5 && rawDeltaCols[pos + m] === rawDeltaCols[pos + m - off]) { ++m; }
                    if (m > bestLen) {
                        bestLen = m;
                        bestOff = off;
                    }
                }
            }
            if (bestLen >= 4) {
                emitSeq(anchor, pos - anchor, bestOff, bestLen);
                pos += bestLen;
                anchor = pos;
            } else {
                ++pos;
            }
        }
        emitSeq(anchor, rawLen - anchor, 0, 0);
        const lz4Cols = Uint8Array.from(out);
        expect(lz4Cols.byteLength).toBeLessThan(rawLen);
        const alignedKeys = (plan.stringsBuffer.byteLength + 3) & ~3;
        const alignedCols = (lz4Cols.byteLength + 3) & ~3;
        const newBaseLength = 32 + alignedKeys + 4 + alignedCols;
        const container = new Uint8Array(16 + newBaseLength);
        container.set(prepacked.subarray(0, 48), 0);
        const outDv = new DataView(container.buffer, container.byteOffset, container.byteLength);
        outDv.setUint32(8, newBaseLength, true);
        outDv.setUint32(16 + 24, baseFlags | 64, true); // V9_FLAG_LZ4_BASE_COLUMNS
        container.set(plan.stringsBuffer, 48);
        const colsOff = 48 + alignedKeys;
        outDv.setUint32(colsOff, lz4Cols.byteLength, true);
        container.set(lz4Cols, colsOff + 4);

        const decoded = parsePersistedTermLookupIndex(container);
        for (const checkRow of [0, 1, 10, 49, 555, rowCount - 1]) {
            expect(getPersistedTermSequence(decoded, checkRow)).toBe(sequences[checkRow]);
            const targetBytes = bytes(`語${checkRow}`);
            expect(findExactRows(decoded, targetBytes, 'expression', hashTermLookupKeyBytes(targetBytes))).toEqual([checkRow]);
        }

        // Reject V9_FLAG_DELTA_SEQUENCE_KEYS combined with V9_FLAG_UNIFORM_SEQUENCE or uncompressed base columns.
        const badUniform = new Uint8Array(container);
        new DataView(badUniform.buffer).setUint32(16 + 24, baseFlags | 64 | 2, true);
        expect(() => parsePersistedTermLookupIndex(badUniform)).toThrow(/Invalid persisted term lookup/);

        const badUncompressed = new Uint8Array(container);
        new DataView(badUncompressed.buffer).setUint32(16 + 24, baseFlags & ~(64 | 256), true);
        expect(() => parsePersistedTermLookupIndex(badUncompressed)).toThrow(/Invalid persisted term lookup/);
    });

    test('querySortedFcBaseExact rejects duplicate sequenceKeys, invalid sequenceRowKeys when sequenceKeyCount=0, and unsorted cross-bucket boundaries', async () => {
        const zstdWasmBytes = await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url));
        const zstdModule = await WebAssembly.compile(zstdWasmBytes);
        await initializeTermContentZstd({module: zstdModule, dictionary: new Uint8Array(0)}, {prewarmWorkers: false});
        // Build minimal V9_FLAG_SORTED_FC_KEYS containers (2 buckets, 82 keys, 512 rows).
        const encodeFcBucket = (/** @type {Uint8Array[]} */ keys) => {
            /** @type {number[]} */
            const out = [];
            let prev = new Uint8Array(0);
            for (let i = 0; i < keys.length; ++i) {
                const k = keys[i];
                let shared = 0;
                const maxShared = Math.min(255, prev.byteLength, k.byteLength);
                while (shared < maxShared && prev[shared] === k[shared]) { ++shared; }
                const suffixLen = k.byteLength - shared;
                out.push(shared);
                if (suffixLen < 255) {
                    out.push(suffixLen);
                } else {
                    out.push(255, suffixLen & 0xff, (suffixLen >>> 8) & 0xff);
                }
                for (let j = shared; j < k.byteLength; ++j) { out.push(k[j]); }
                prev = k;
            }
            return Uint8Array.from(out);
        };
        const buildSortedFcContainer = (
            /** @type {Uint8Array[][]} */ buckets,
            /** @type {number[]} */ seqRowKeys,
            /** @type {number[]} */ seqKeys,
        ) => {
            const keyCount = buckets.reduce((a, b) => a + b.length, 0);
            const rawKeyBytesLen = buckets.reduce((a, b) => a + b.reduce((s, k) => s + k.byteLength, 0), 0);
            const bucketCount = buckets.length;
            const firstKeys = buckets.map((b) => b[0]);
            const firstKeysBytesLen = firstKeys.reduce((a, k) => a + k.byteLength, 0);
            const compBuckets = [];
            const rawLens = [];
            for (const b of buckets) {
                const raw = encodeFcBucket(b);
                rawLens.push(raw.byteLength);
                compBuckets.push(compressTermContentZstd(raw, null, 1));
            }
            const firstIdsOff = 8;
            const idsBytes = (((bucketCount + 1) * 2) + 3) & ~3;
            const firstByteOffsOff = firstIdsOff + idsBytes;
            const compOffsOff = firstByteOffsOff + ((bucketCount + 1) * 4);
            const rawLensOff = compOffsOff + ((bucketCount + 1) * 4);
            const firstKeysOff = rawLensOff + (bucketCount * 4);
            const payloadOff = firstKeysOff + ((firstKeysBytesLen + 3) & ~3);
            const totalComp = compBuckets.reduce((a, c) => a + c.byteLength, 0);
            const storedKeys = new Uint8Array(payloadOff + totalComp);
            const skDv = new DataView(storedKeys.buffer);
            skDv.setUint32(0, bucketCount, true);
            skDv.setUint32(4, firstKeysBytesLen, true);
            let kId = 0;
            let fkOff = 0;
            let cOff = 0;
            for (let b = 0; b < bucketCount; ++b) {
                skDv.setUint16(firstIdsOff + (b * 2), kId, true);
                skDv.setUint32(firstByteOffsOff + (b * 4), fkOff, true);
                skDv.setUint32(compOffsOff + (b * 4), cOff, true);
                skDv.setUint32(rawLensOff + (b * 4), rawLens[b], true);
                storedKeys.set(firstKeys[b], firstKeysOff + fkOff);
                storedKeys.set(compBuckets[b], payloadOff + cOff);
                kId += buckets[b].length;
                fkOff += firstKeys[b].byteLength;
                cOff += compBuckets[b].byteLength;
            }
            skDv.setUint16(firstIdsOff + (bucketCount * 2), kId, true);
            skDv.setUint32(firstByteOffsOff + (bucketCount * 4), fkOff, true);
            skDv.setUint32(compOffsOff + (bucketCount * 4), cOff, true);

            // Build raw delta base columns (noReadings=true, non-uniform sequence, rowCount=seqRowKeys.length).
            const rowCount = seqRowKeys.length;
            const u16Bytes = ((rowCount * 2 * 2) + 3) & ~3;
            const rawCols = new Uint8Array(u16Bytes + (seqKeys.length * 4));
            const rcDv = new DataView(rawCols.buffer);
            // expressionKeys deltas: [0, 1, 1, ...] -> [0, 1, 2, ...]
            let prevExpr = 0;
            for (let r = 0; r < rowCount; ++r) {
                const cur = r % keyCount;
                rcDv.setUint16(r * 2, (cur - prevExpr) & 0xffff, true);
                prevExpr = cur;
            }
            let prevSeq = 0;
            for (let r = 0; r < rowCount; ++r) {
                rcDv.setUint16((rowCount + r) * 2, (seqRowKeys[r] - prevSeq) & 0xffff, true);
                prevSeq = seqRowKeys[r];
            }
            for (let s = 0; s < seqKeys.length; ++s) {
                rcDv.setInt32(u16Bytes + (s * 4), seqKeys[s], true);
            }
            const compCols = compressTermContentZstd(rawCols, null, 1);
            const alignedKeys = (storedKeys.byteLength + 3) & ~3;
            const alignedCols = (compCols.byteLength + 3) & ~3;
            const baseLen = 32 + alignedKeys + 4 + alignedCols;
            const container = new Uint8Array(16 + baseLen);
            const dv = new DataView(container.buffer);
            dv.setUint32(0, 0x37494c4d, true);
            dv.setUint32(4, 9, true);
            dv.setUint32(8, baseLen, true);
            dv.setUint32(12, 0, true);
            dv.setUint32(16 + 0, rowCount, true);
            dv.setUint32(16 + 4, keyCount, true);
            dv.setUint32(16 + 8, rawKeyBytesLen, true);
            dv.setUint32(16 + 12, 9, true); // formatVersion
            dv.setUint32(16 + 16, seqKeys.length, true); // sequenceKeyCount
            dv.setUint32(16 + 20, 0, true); // readingPostingCount
            // NO_READINGS(4) | U8_KEY_LENGTHS(8) | OMIT_DERIVED(32) | ZSTD_KEYS(128) | ZSTD_BASE_COLUMNS(256) | SORTED_FC_KEYS(512)
            dv.setUint32(16 + 24, 4 | 8 | 32 | 128 | 256 | 512, true);
            dv.setUint32(16 + 28, storedKeys.byteLength, true);
            container.set(storedKeys, 48);
            const colsOff = 48 + alignedKeys;
            dv.setUint32(colsOff, compCols.byteLength, true);
            container.set(compCols, colsOff + 4);
            return container;
        };

        const qBytes = bytes('aaa_long_padding_key_000000000000000000000000000000');
        const qHash = hashTermLookupKeyBytes(qBytes);
        const makeBigBucket = (/** @type {string} */ p0, /** @type {string} */ p1) => {
            const arr = [bytes(`${p0}_long_padding_key_000000000000000000000000000000`)];
            for (let i = 1; i <= 40; ++i) {
                arr.push(bytes(`${p1}_long_padding_key_${String(i).padStart(30, '0')}`));
            }
            return arr;
        };

        // 1) Duplicate sequenceKeys [42, 42] must be rejected on exact lookup.
        const dupSeqContainer = buildSortedFcContainer(
            [makeBigBucket('aaa', 'aab'), makeBigBucket('ccc', 'ccd')],
            Array.from({length: 512}, (_, i) => i % 2),
            [42, 42],
        );
        expect(() => parseChecksummedPersistedTermLookupIndex(dupSeqContainer, null, null, [{bytes: qBytes, hash: qHash}])).toThrow(/sequence key/i);

        // 2) sequenceKeyCount === 0 with non-U16_NULL sequenceRowKeys must be rejected.
        const zeroSeqContainer = buildSortedFcContainer(
            [makeBigBucket('aaa', 'aab'), makeBigBucket('ccc', 'ccd')],
            Array.from({length: 512}, () => 0),
            [],
        );
        expect(() => parseChecksummedPersistedTermLookupIndex(zeroSeqContainer, null, null, [{bytes: qBytes, hash: qHash}])).toThrow(/sequence row key/i);

        // 3) Cross-bucket boundary corruption: bucket 0 ends with 'ddd...' >= bucket 1's firstKey 'ccc...'.
        const badBoundaryContainer = buildSortedFcContainer(
            [makeBigBucket('aaa', 'ddd'), makeBigBucket('ccc', 'ccd')],
            Array.from({length: 512}, (_, i) => i % 2),
            [10, 20],
        );
        expect(() => parseChecksummedPersistedTermLookupIndex(badBoundaryContainer, null, null, [{bytes: qBytes, hash: qHash}])).toThrow(/Unsorted boundary/);

        // 4) inspectPersistedTermLookupSortedFcZstdJobs reports exact rawColsByteLength (without keyLengthsBytes).
        const validSortedFc = buildSortedFcContainer(
            [makeBigBucket('aaa', 'aab'), makeBigBucket('ccc', 'ccd')],
            Array.from({length: 512}, (_, i) => i % 2),
            [10, 20],
        );
        const jobs = inspectPersistedTermLookupSortedFcZstdJobs(validSortedFc, [{bytes: qBytes, hash: qHash}]);
        expect(jobs).not.toBeNull();
        expect(jobs?.baseColumns).not.toBeNull();
        // rowCount=512, baseRowColumns=2 (expr + seq, noReadings=true), sequenceKeyCount=2 -> 512*2*2 + 2*4 = 2056.
        expect(jobs?.baseColumns?.maxOutputSize).toBe(2056);

        // 5) skipBaseColumnsIfNoBuckets skips baseColumns decode when no bucket can match the query.
        const outOfRangeQuery = bytes('000_before_first_bucket_000000000000000000000000000');
        const outOfRangeHash = hashTermLookupKeyBytes(outOfRangeQuery);
        expect(inspectPersistedTermLookupSortedFcZstdJobs(validSortedFc, [{bytes: outOfRangeQuery, hash: outOfRangeHash}], true)).toBeNull();
        const jobsWithoutSkip = inspectPersistedTermLookupSortedFcZstdJobs(validSortedFc, [{bytes: outOfRangeQuery, hash: outOfRangeHash}], false);
        expect(jobsWithoutSkip?.buckets).toHaveLength(0);
        expect(jobsWithoutSkip?.baseColumns).not.toBeNull();

        // 6) predecodedZstdBaseColumns passed to SORTED_FC exact lookup must never be mutated in place.
        const colsJob = jobs?.baseColumns;
        if (!colsJob) { throw new Error('Expected baseColumns job'); }
        const rawDeltaCols = decompressTermContentZstd(colsJob.src, null, {maxOutputSize: colsJob.maxOutputSize});
        const rawDeltaColsSnapshot = new Uint8Array(rawDeltaCols);
        const parsedFromPredecoded = parseChecksummedPersistedTermLookupIndex(
            validSortedFc,
            null,
            null,
            [{bytes: qBytes, hash: qHash}],
            {predecodedZstdBaseColumns: rawDeltaCols},
        );
        expect(rawDeltaCols).toEqual(rawDeltaColsSnapshot);
        expect(parsedFromPredecoded.exactOnlyMatches).toHaveLength(1);
        expect(parsedFromPredecoded.exactOnlyMatches?.[0].expressionRows.length).toBeGreaterThan(0);
    });

    test('rejects READING_EQUALS_EXPRESSION_U32 when readingEqualsExpression is false and mismatched validatedReadingPostingCount', () => {
        const builder = createTermRecordPreinternedPlanBuilder(4);
        const keyId = builder.internStringBytes(new TextEncoder().encode('語'));
        const validPlan = builder.buildPlan([keyId], [keyId], 1);
        const corruptedPlan = {...validPlan, readingIndexes: new Uint32Array([0xffffffff])};
        expect(() => encodePersistedTermLookupIndexFromPreinternedPlan(corruptedPlan, [false], new Int32Array([-1]), 1))
            .toThrow(/Invalid preinterned term-record key reference/);

        expect(() => encodePersistedTermLookupIndexFromValidatedPreinternedPlan(validPlan, [false], new Int32Array([-1]), 1, 0))
            .toThrow(/Invalid term lookup index reading posting count/);
    });

    test('restores native ZigZag delta planes with odd row and key counts', async () => {
        const wasm = await readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(wasm);
        const {memory, __heap_base: heapBase, restoreDeltaPlanes} = instance.exports;
        if (
            !(memory instanceof WebAssembly.Memory) || !(heapBase instanceof WebAssembly.Global) ||
            typeof heapBase.value !== 'number' || typeof restoreDeltaPlanes !== 'function'
        ) {
            throw new Error('Expected native delta plane restoration');
        }
        const srcPtr = (heapBase.value + 3) & ~3;
        const keyLengths = new Uint16Array([1, 257, 65534]);
        const rowDeltas = [-32768, -257, -1, 0, 1, 32767, 256, -255, 127];
        const sequenceDeltas = [-2147483648, 2147483647, 0, -1, 1, 0x12345678];
        const rowCount = 3;
        const start = keyLengths.byteLength;
        for (const noReadings of [true, false]) {
            const rowWords = rowCount * (noReadings ? 2 : 3);
            const seqStart = (start + rowWords * 2 + 3) & ~3;
            const length = seqStart + sequenceDeltas.length * 4;
            const canonical = new Uint8Array(length);
            new Uint16Array(canonical.buffer, 0, keyLengths.length).set(keyLengths);
            new Int16Array(canonical.buffer, start, rowWords).set(rowDeltas.slice(0, rowWords));
            new Int32Array(canonical.buffer, seqStart).set(sequenceDeltas);
            // V9 flag 4 omits the reading column, leaving two bytes of padding here.
            const flags = V9_FLAG_DELTA_SEQUENCE_KEYS | (noReadings ? 4 : 0);
            const encoded = encodeV9DeltaPlanes(canonical, flags, rowCount, keyLengths.length);
            const dstPtr = srcPtr + length;
            const missing = dstPtr + length - memory.buffer.byteLength;
            if (missing > 0) { memory.grow(Math.ceil(missing / 65536)); }
            const source = new Uint8Array(memory.buffer, srcPtr, length);
            const restored = new Uint8Array(memory.buffer, dstPtr, length);
            source.set(encoded);
            restored.fill(0xff);
            expect(restoreDeltaPlanes(srcPtr, dstPtr, length, start, rowWords)).toBe(1);
            expect(restored).toEqual(canonical);
            expect(source).toEqual(encoded);

            for (const [badLength, badStart, badRowWords] of [
                [length - 1, start, rowWords],
                [length, start + 1, rowWords],
                [length, length + 2, rowWords],
                [length, start, (length - start) / 2 + 1],
            ]) {
                expect(restoreDeltaPlanes(srcPtr, dstPtr, badLength, badStart, badRowWords)).toBe(0);
            }
            expect(restored).toEqual(canonical);
            expect(source).toEqual(encoded);
        }
    });

    test('queries checksummed compact kana keys in native scratch and falls back on native failure', async () => {
        const {encodeCompactKanaUtf8, registerNativeLookupIndexAccelerators, V9_FLAG_COMPACT_KANA_KEYS} = await import('../ext/js/dictionary/term-lookup-index.js');
        const zstdModule = await WebAssembly.compile(await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url)));
        await initializeTermContentZstd({module: zstdModule, dictionary: new Uint8Array(0)}, {prewarmWorkers: false});
        const validator = await readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(validator);
        const queryBaseExact = createNativeExactBaseQuerier(instance);
        if (queryBaseExact === null) { throw new Error('Expected native exact querier'); }

        const keyTexts = ['日本', 'にほん', 'る之🐋なまむぎなまごめなまたまご'.repeat(3)];
        const canonicalKeys = bytes(keyTexts.join(''));
        const compactKeys = encodeCompactKanaUtf8(canonicalKeys);
        if (compactKeys === null) { throw new Error('Expected compact kana keys'); }
        const rowCount = 512;
        const rawColumns = new Uint8Array(4 + rowCount * 4 + 4);
        rawColumns.set(keyTexts.map((key) => bytes(key).byteLength));
        new Uint16Array(rawColumns.buffer, 4, rowCount).set([0, 1, 1]);
        const readings = new Uint16Array(rawColumns.buffer, 4 + rowCount * 2, rowCount);
        readings.fill(0xffff);
        readings[0] = 1;
        new DataView(rawColumns.buffer).setInt32(rawColumns.byteLength - 4, 42, true);
        const storedColumns = compressTermContentZstd(rawColumns, null, 1);
        const makeRetainedPayload = (/** @type {Uint8Array} */ compact) => {
            const storedKeys = compressTermContentZstd(compact, null, 1);
            const columnsOffset = 48 + ((storedKeys.byteLength + 3) & ~3);
            const payload = new Uint8Array(columnsOffset + 4 + ((storedColumns.byteLength + 3) & ~3));
            // V9 flags 2 and 8 select a uniform sequence and byte-sized key lengths.
            const flags = 2 | 8 | V9_FLAG_OMIT_DERIVED | V9_FLAG_ZSTD_KEYS | V9_FLAG_ZSTD_BASE_COLUMNS | V9_FLAG_COMPACT_KANA_KEYS;
            new Uint32Array(payload.buffer).set([
                0x37494c4d,
                9,
                payload.byteLength - 16,
                0,
                rowCount,
                keyTexts.length,
                canonicalKeys.byteLength,
                9,
                1,
                1,
                flags,
                storedKeys.byteLength,
            ]);
            payload.set(storedKeys, 48);
            new DataView(payload.buffer).setUint32(columnsOffset, storedColumns.byteLength, true);
            payload.set(storedColumns, columnsOffset + 4);
            rememberNativeTermLookupEncoding(payload, {...nativeProof(payload), derivedHash: 0});
            const chunk = new Uint8Array(40 + payload.byteLength);
            const proof = getNativeTermLookupEncoding(payload);
            if (proof === null) { throw new Error('Expected native writer proof'); }
            copyTermLookupWriterPayload(chunk, 40, payload, proof);
            return {chunk, baseHash: proof.baseHash, derivedHash: proof.derivedHash};
        };
        const retained = makeRetainedPayload(compactKeys);
        const lookup = (query = 'にほん', evidence = retained, predecodedZstdKeyBytes = /** @type {Uint8Array|null} */ (null)) => {
            const queryBytes = bytes(query);
            return parseChecksummedPersistedTermLookupIndex(evidence.chunk.subarray(40), null, evidence, [
                {bytes: queryBytes, hash: hashTermLookupKeyBytes(queryBytes)},
            ], {compactMatchedRowsOnly: true, predecodedZstdKeyBytes});
        };

        try {
            let nativeQueries = 0;
            registerNativeLookupIndexAccelerators({
                queryBaseExact: (params) => {
                    expect(params.useCompactKanaKeys).toBe(true);
                    expect(params.storedKeyBytes).toEqual(compactKeys);
                    ++nativeQueries;
                    return queryBaseExact(params);
                },
                decodeCompactKana: () => { throw new Error('Unexpected standalone kana decode'); },
            });
            const hit = lookup();
            expect(hit.exactOnlyMatches?.map(({expressionRows, readingRows}) => [expressionRows, readingRows])).toEqual([[[1], [0]]]);
            expect(hit.exactMatchedRows?.get(0)).toEqual({expressionBytes: bytes('日本'), readingBytes: bytes('にほん'), sequence: 42});
            expect(lookup('きつね').exactOnlyMatches).toEqual([]);
            // The compact byte for か (0x8b) occurs inside る, 之 and 🐋.
            expect(lookup('か').exactOnlyMatches).toEqual([]);
            expect(nativeQueries).toBe(1);
            expect(lookup('にほん', retained, compactKeys).exactOnlyMatches).toEqual(hit.exactOnlyMatches);
            expect(nativeQueries).toBe(2);

            registerNativeLookupIndexAccelerators({queryBaseExact: () => null});
            expect(lookup().exactOnlyMatches).toEqual(hit.exactOnlyMatches);

            registerNativeLookupIndexAccelerators({queryBaseExact});
            const malformed = new Uint8Array(compactKeys);
            malformed[malformed.byteLength - 1] = 0xf8;
            expect(() => lookup('にほん', makeRetainedPayload(malformed))).toThrow('Invalid Zstd lookup key block');
        } finally {
            registerNativeLookupIndexAccelerators(null);
        }
    });

    test('streams short front-coded suffixes across scratch and bucket boundaries', async () => {
        const {readFile} = await import('node:fs/promises');
        const {createNativeSortedFcBucketExactQuerier, createNativeSortedFcBucketKeyExtractor} = await import('../ext/js/dictionary/term-lookup-native-validation.js');
        const wasm = await readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(wasm, {});
        const query = createNativeSortedFcBucketExactQuerier(instance);
        const extract = createNativeSortedFcBucketKeyExtractor(instance);
        const enc = new TextEncoder();
        const keys = ['a', 'ab', 'abc', 'abd', 'abe12345678901234', 'abe12345678901235', 'ac', 'b', 'c'.repeat(16), 'd'.repeat(17), 'e', 'ef'].map((key) => enc.encode(key));
        /** @type {number[]} */
        const bytes = [];
        for (let i = 0; i < keys.length; ++i) {
            let shared = 0;
            while (i > 0 && shared < keys[i - 1].length && keys[i - 1][shared] === keys[i][shared]) { ++shared; }
            bytes.push(shared, keys[i].length - shared, ...keys[i].subarray(shared));
        }
        const fc = Uint8Array.from(bytes);
        for (const maxKeyLen of [17, 18, 255]) {
            for (const skipValidation of [false, true]) {
                const params = {fc, bucketKeyCount: keys.length, maxKeyLen, expectedFirstKey: keys[0], nextFirstKey: enc.encode('g'), skipValidation};
                const sortedLocalIds = keys.map((_, i) => i);
                const result = query?.({...params, sortedQueries: keys});
                expect([...(result?.localIds ?? [])]).toStrictEqual(sortedLocalIds);
                const extracted = extract?.({...params, sortedLocalIds});
                expect(sortedLocalIds.map((i) => extracted?.keyBytes.slice(extracted.offsets[i], extracted.offsets[i + 1]))).toStrictEqual(keys);
                const truncated = {...params, fc: fc.subarray(0, -1)};
                expect(query?.({...truncated, sortedQueries: [keys[keys.length - 1]]})).toBeNull();
                expect(extract?.({...truncated, sortedLocalIds})).toBeNull();
            }
        }
    });

    test('round-trips V9_FLAG_COMPACT_KANA_KEYS via decodeCompactKanaLookupKeys and native querySortedFcBucketExact', async () => {
        const {readFile} = await import('node:fs/promises');
        const {decodeCompactKanaLookupKeys, registerNativeLookupIndexAccelerators, V9_FLAG_COMPACT_KANA_KEYS} = await import('../ext/js/dictionary/term-lookup-index.js');
        const {createNativeCompactKanaDecoder, createNativeSortedFcBucketExactQuerier} = await import('../ext/js/dictionary/term-lookup-native-validation.js');
        expect(V9_FLAG_COMPACT_KANA_KEYS).toBe(2048);

        const parserBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const valBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url));
        const {instance: pInst} = await WebAssembly.instantiate(parserBytes, {});
        const {instance: vInst} = await WebAssembly.instantiate(valBytes, {});
        const pExp = /** @type {Record<string, Function>} */ (pInst.exports);
        const pMem = /** @type {WebAssembly.Memory} */ (pInst.exports.memory);
        const enc = new TextEncoder();
        const sample = enc.encode('にほんご・カタカナ・漢字・🎉'.repeat(120));
        const srcPtr = Number(pExp.wasm_alloc(sample.byteLength));
        const dstPtr = Number(pExp.wasm_alloc(sample.byteLength));
        new Uint8Array(pMem.buffer, srcPtr, sample.byteLength).set(sample);
        const ckLen = Number(pExp.encode_compact_kana_utf8(srcPtr, sample.byteLength, dstPtr));
        expect(ckLen).toBeGreaterThan(0);
        expect(ckLen).toBeLessThan(sample.byteLength);
        const compact = new Uint8Array(pMem.buffer.slice(dstPtr, dstPtr + ckLen));

        const decodeCompactKana = createNativeCompactKanaDecoder(vInst);
        const querySortedFcBucketExact = createNativeSortedFcBucketExactQuerier(vInst);
        expect(decodeCompactKana).not.toBeNull();
        expect(querySortedFcBucketExact).not.toBeNull();
        registerNativeLookupIndexAccelerators({
            ...(decodeCompactKana !== null ? {decodeCompactKana} : {}),
            ...(querySortedFcBucketExact !== null ? {querySortedFcBucketExact} : {}),
        });
        try {
            expect(decodeCompactKanaLookupKeys(compact, sample.byteLength)).toStrictEqual(sample);
            const bad = new Uint8Array(compact);
            bad[bad.byteLength - 1] = 0xf8;
            expect(() => decodeCompactKanaLookupKeys(bad, sample.byteLength)).toThrow(/Invalid Zstd lookup key block/);

            // Test streaming querySortedFcBucketExact on sorted front-coded keys.
            const keys = ['alpha', 'alpine', 'alphabet', 'beta', 'delta', 'gamma'].sort().map((s) => enc.encode(s));
            /** @type {number[]} */
            const fcArr = [];
            for (let i = 0; i < keys.length; ++i) {
                let shared = 0;
                if (i > 0) {
                    const prev = keys[i - 1];
                    const lim = Math.min(255, prev.byteLength, keys[i].byteLength);
                    while (shared < lim && prev[shared] === keys[i][shared]) { ++shared; }
                }
                const suf = keys[i].subarray(shared);
                fcArr.push(shared, suf.byteLength, ...suf);
            }
            const fc = new Uint8Array(fcArr);
            const res = querySortedFcBucketExact?.({
                fc,
                bucketKeyCount: keys.length,
                maxKeyLen: 64,
                expectedFirstKey: keys[0],
                nextFirstKey: enc.encode('zeta'),
                sortedQueries: [enc.encode('aardvark'), enc.encode('alpine'), enc.encode('charlie'), enc.encode('gamma'), enc.encode('omega')],
                skipValidation: false,
            });
            expect(res?.matched).toBe(2);
            expect([...(res?.localIds ?? [])]).toStrictEqual([0xffffffff, 2, 0xffffffff, 5, 0xffffffff]);

            // Validation must reject wrong nextFirstKey boundary when skipValidation=false.
            const badBoundary = querySortedFcBucketExact?.({
                fc,
                bucketKeyCount: keys.length,
                maxKeyLen: 64,
                expectedFirstKey: keys[0],
                nextFirstKey: enc.encode('alpha'),
                sortedQueries: [enc.encode('alpha')],
                skipValidation: false,
            });
            expect(badBoundary).toBeNull();

            // Test streaming extractSortedFcKeysByLocalIds.
            const {createNativeSortedFcBucketKeyExtractor} = await import('../ext/js/dictionary/term-lookup-native-validation.js');
            const extractSortedFcKeysByLocalIds = createNativeSortedFcBucketKeyExtractor(vInst);
            expect(extractSortedFcKeysByLocalIds).not.toBeNull();
            const extracted = extractSortedFcKeysByLocalIds?.({
                fc,
                bucketKeyCount: keys.length,
                maxKeyLen: 64,
                expectedFirstKey: keys[0],
                nextFirstKey: enc.encode('zeta'),
                sortedLocalIds: [1, 4],
                skipValidation: false,
            });
            expect(extracted).not.toBeNull();
            const dec = new TextDecoder();
            const extractedStrings = [0, 1].map((t) => dec.decode(extracted?.keyBytes.subarray(extracted.offsets[t], extracted.offsets[t + 1])));
            expect(extractedStrings).toStrictEqual([dec.decode(keys[1]), dec.decode(keys[4])]);

            // Early-stop with skipValidation=true ignores trailing corruption after target_local_ids.
            const corruptTail = new Uint8Array(fc);
            corruptTail[corruptTail.byteLength - 5] = 0x61; // 'gamma' -> 'aamma' (< 'delta')
            const earlyRes = extractSortedFcKeysByLocalIds?.({
                fc: corruptTail,
                bucketKeyCount: keys.length,
                maxKeyLen: 64,
                expectedFirstKey: keys[0],
                nextFirstKey: null,
                sortedLocalIds: [0, 2],
                skipValidation: true,
            });
            expect(earlyRes).not.toBeNull();
            expect([0, 1].map((t) => dec.decode(earlyRes?.keyBytes.subarray(earlyRes.offsets[t], earlyRes.offsets[t + 1])))).toStrictEqual([dec.decode(keys[0]), dec.decode(keys[2])]);

            // Strict validation rejects the same corrupted tail.
            expect(extractSortedFcKeysByLocalIds?.({
                fc: corruptTail,
                bucketKeyCount: keys.length,
                maxKeyLen: 64,
                expectedFirstKey: keys[0],
                nextFirstKey: null,
                sortedLocalIds: [0, 2],
                skipValidation: false,
            })).toBeNull();
        } finally {
            registerNativeLookupIndexAccelerators(null);
        }
    });

    test('buildTermLookupLeadByteMask filters ASCII vs UTF-8 kana lead bytes and handles empty inputs', () => {
        const enc = new TextEncoder();
        const items = ['alpha', 'Beta', '123', ''].map((s) => enc.encode(s));
        let total = 0;
        const offsets = new Uint32Array(items.length);
        const lengths = new Uint16Array(items.length);
        for (let i = 0; i < items.length; ++i) {
            offsets[i] = total;
            lengths[i] = items[i].byteLength;
            total += items[i].byteLength;
        }
        const buf = new Uint8Array(total);
        for (let i = 0; i < items.length; ++i) {
            buf.set(items[i], offsets[i]);
        }
        const mask = buildTermLookupLeadByteMask(buf, offsets, lengths);
        expect(mask).not.toBeNull();
        if (mask === null) { return; }
        expect(termLookupLeadByteMaskMayContain(mask, enc.encode('apple'))).toBe(true);
        expect(termLookupLeadByteMaskMayContain(mask, enc.encode('Big'))).toBe(true);
        expect(termLookupLeadByteMaskMayContain(mask, enc.encode('1st'))).toBe(true);
        expect(termLookupLeadByteMaskMayContain(mask, enc.encode('zebra'))).toBe(false);
        expect(termLookupLeadByteMaskMayContain(mask, enc.encode('にほん'))).toBe(false);
        expect(termLookupLeadByteMaskMayContain(mask, enc.encode('日本'))).toBe(false);
        expect(termLookupLeadByteMaskMayContain(mask, new Uint8Array(0))).toBe(false);
        expect(buildTermLookupLeadByteMask(new Uint8Array(0), new Uint32Array(0), new Uint16Array(0))).toBeNull();
        expect(buildTermLookupLeadByteMask(new Uint8Array(0), new Uint32Array([0]), new Uint16Array([0]))).toBeNull();
    });

    test('build_term_lookup_lead_byte_mask matches JS bit-for-bit and validates bounds', async () => {
        const {readFile} = await import('node:fs/promises');
        const parserBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const {instance} = await WebAssembly.instantiate(parserBytes, {});
        const exp = /** @type {Record<string, Function>} */ (instance.exports);
        const mem = /** @type {WebAssembly.Memory} */ (instance.exports.memory);
        expect(typeof exp.build_term_lookup_lead_byte_mask).toBe('function');

        const enc = new TextEncoder();
        const rawItems = [
            ...['alpha', 'Beta', '123', '', 'にほん', 'カタカナ', '日本', '日本語'].map((s) => enc.encode(s)),
            ...Array.from({length: 256}, (_, b) => Uint8Array.from([b])),
        ];
        let total = 0;
        const offsets = new Uint32Array(rawItems.length);
        const lengths = new Uint16Array(rawItems.length);
        for (let i = 0; i < rawItems.length; ++i) {
            offsets[i] = total;
            lengths[i] = rawItems[i].byteLength;
            total += rawItems[i].byteLength;
        }
        const buf = new Uint8Array(total);
        for (let i = 0; i < rawItems.length; ++i) {
            buf.set(rawItems[i], offsets[i]);
        }
        const jsMask = buildTermLookupLeadByteMask(buf, offsets, lengths);
        expect(jsMask).not.toBeNull();

        exp.wasm_reset_heap();
        const strPtr = exp.wasm_alloc(buf.byteLength) >>> 0;
        const offPtr = exp.wasm_alloc(offsets.byteLength) >>> 0;
        const lenPtr = exp.wasm_alloc(lengths.byteLength) >>> 0;
        const outPtr = exp.wasm_alloc(32) >>> 0;
        new Uint8Array(mem.buffer, strPtr, buf.byteLength).set(buf);
        new Uint32Array(mem.buffer, offPtr, offsets.length).set(offsets);
        new Uint16Array(mem.buffer, lenPtr, lengths.length).set(lengths);
        expect(exp.build_term_lookup_lead_byte_mask(strPtr, buf.byteLength, offPtr, lenPtr, rawItems.length, outPtr)).toBe(1);
        expect(new Uint32Array(mem.buffer, outPtr, 8)).toEqual(jsMask);

        // Empty-length key only returns 0.
        const emptyLenPtr = exp.wasm_alloc(2) >>> 0;
        new Uint16Array(mem.buffer, emptyLenPtr, 1).set([0]);
        expect(exp.build_term_lookup_lead_byte_mask(strPtr, buf.byteLength, offPtr, emptyLenPtr, 1, outPtr)).toBe(0);

        // Out-of-bounds offset returns -1.
        const badOffPtr = exp.wasm_alloc(4) >>> 0;
        new Uint32Array(mem.buffer, badOffPtr, 1).set([buf.byteLength]);
        expect(exp.build_term_lookup_lead_byte_mask(strPtr, buf.byteLength, badOffPtr, lenPtr, 1, outPtr)).toBe(-1);
    });

    test('wave4c decodeCompactKana and encode_compact_kana_utf8 handle SWAR/SIMD boundaries and malformed UTF-8', async () => {
        const {readFile} = await import('node:fs/promises');
        const {
            decodeCompactKanaLookupKeys,
            encodeCompactKanaUtf8,
            anyExactQueryKeyBytesPresent,
            registerNativeLookupIndexAccelerators,
        } = await import('../ext/js/dictionary/term-lookup-index.js');
        const {createNativeCompactKanaDecoder} = await import('../ext/js/dictionary/term-lookup-native-validation.js');

        const parserBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url));
        const valBytes = await readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url));
        const {instance: pInst} = await WebAssembly.instantiate(parserBytes, {});
        const {instance: vInst} = await WebAssembly.instantiate(valBytes, {});
        const pExp = /** @type {Record<string, Function>} */ (pInst.exports);
        const pMem = /** @type {WebAssembly.Memory} */ (pInst.exports.memory);
        const decodeCompactKana = createNativeCompactKanaDecoder(vInst);
        expect(decodeCompactKana).not.toBeNull();
        registerNativeLookupIndexAccelerators(decodeCompactKana !== null ? {decodeCompactKana} : null);

        /**
         * @param {Uint8Array} src
         * @returns {number}
         */
        const wasmEncode = (src) => {
            pExp.wasm_reset_heap();
            const srcPtr = Number(pExp.wasm_alloc(Math.max(1, src.byteLength)));
            const dstPtr = Number(pExp.wasm_alloc(Math.max(1, src.byteLength)));
            if (src.byteLength > 0) {
                new Uint8Array(pMem.buffer, srcPtr, src.byteLength).set(src);
            }
            const len = Number(pExp.encode_compact_kana_utf8(srcPtr, src.byteLength, dstPtr));
            if (len < 0) { return len; }
            expect(new Uint8Array(pMem.buffer.slice(dstPtr, dstPtr + len))).toStrictEqual(encodeCompactKanaUtf8(src));
            return len;
        };

        try {
            const enc = new TextEncoder();
            const cases = [
                'a',
                '0123456',
                '0123456あ',
                '01234567',
                '01234567あ',
                '0123456789abcde',
                '0123456789abcdeあ',
                '0123456789abcdef',
                '0123456789abcdef01234567あ',
                '0123456789abcdef0123456789abcdefX',
                'あ',
                'あい',
                'あいう',
                'あいうえ',
                'あいうえお',
                'あいうえおかきくけこさしすせそ'.repeat(7),
                'アイウエオカキクケコヴヵヶ',
                '日本語漢字東京大阪京都北海道',
                'あ日ア本い語ッ遠'.repeat(17),
                '\u303f\u3040\u307f\u3080\u30bf\u30c0\u30ff\u3100',
                'éñλЖ',
                '🎉🚀𠀋',
                'ascii_1234567890123456_ひらがな12345_カタカナ_漢字_é_🎉',
                '\u0800\u0fff\ud7ff\ue000\uffff',
            ];
            for (const text of cases) {
                const utf8 = enc.encode(text);
                const jsEncoded = encodeCompactKanaUtf8(utf8);
                expect(jsEncoded).not.toBeNull();
                const ckLen = wasmEncode(utf8);
                expect(ckLen).toBe(jsEncoded?.byteLength);
                if (jsEncoded !== null) {
                    expect(decodeCompactKanaLookupKeys(jsEncoded, utf8.byteLength)).toStrictEqual(utf8);
                    expect(anyExactQueryKeyBytesPresent(jsEncoded, [{bytes: jsEncoded, hash: 0}])).toBe(true);
                }
            }

            // Reject malformed continuations even after the output has contracted.
            for (const lead of [0xe1, 0xe3, 0xe4, 0xef]) {
                for (const bad of [0x00, 0x7f, 0xc0, 0xff]) {
                    const prefix = [0xe3, 0x81, 0x82, lead];
                    expect(wasmEncode(Uint8Array.of(...prefix, bad, 0x80))).toBe(-1);
                    expect(wasmEncode(Uint8Array.of(...prefix, 0x81, bad))).toBe(-1);
                }
            }

            // Large mixed buffer (>= 1024 B) triggers the WASM SIMD128/SWAR decodeCompactKana path.
            const bigStr = [
                '0123456789abcdef0123456789abcdef',
                'あいうえおかきくけこさしすせそたちつてとなにぬねの',
                'アイウエオカキクケコサシスセソ',
                '日本語辞典東京大学自然言語処理',
                'éλЖ',
                '🎉𠀋',
                'あ',
            ].join('').repeat(12);
            const bigUtf8 = enc.encode(bigStr);
            const bigCk = encodeCompactKanaUtf8(bigUtf8);
            expect(bigCk).not.toBeNull();
            if (bigCk !== null) {
                expect(bigCk.byteLength).toBeGreaterThanOrEqual(1024);
                expect(wasmEncode(bigUtf8)).toBe(bigCk.byteLength);
                expect(decodeCompactKanaLookupKeys(bigCk, bigUtf8.byteLength)).toStrictEqual(bigUtf8);
                // Mismatched expectedUtf8Length must reject.
                expect(() => decodeCompactKanaLookupKeys(bigCk, bigUtf8.byteLength + 1)).toThrow(/Invalid Zstd lookup key block/);
                // Corrupt 1-byte / surrogate / invalid continuation inside WASM path.
                const badSurrogate = new Uint8Array(bigCk.byteLength + 3);
                badSurrogate.set(bigCk, 0);
                badSurrogate.set([0xed, 0xa0, 0x80], bigCk.byteLength);
                expect(() => decodeCompactKanaLookupKeys(badSurrogate, bigUtf8.byteLength + 3)).toThrow(/Invalid Zstd lookup key block/);
                const badOverlong = new Uint8Array(bigCk.byteLength + 3);
                badOverlong.set(bigCk, 0);
                badOverlong.set([0xe0, 0x9f, 0x80], bigCk.byteLength);
                expect(() => decodeCompactKanaLookupKeys(badOverlong, bigUtf8.byteLength + 3)).toThrow(/Invalid Zstd lookup key block/);
                const badKata = new Uint8Array(bigCk.byteLength + 2);
                badKata.set(bigCk, 0);
                badKata.set([0xc0, 0x41], bigCk.byteLength);
                expect(() => decodeCompactKanaLookupKeys(badKata, bigUtf8.byteLength + 3)).toThrow(/Invalid Zstd lookup key block/);
                const badKanji = new Uint8Array(bigCk.byteLength + 3);
                badKanji.set(bigCk, 0);
                badKanji.set([0xe6, 0x41, 0xa5], bigCk.byteLength);
                expect(() => decodeCompactKanaLookupKeys(badKanji, bigUtf8.byteLength + 3)).toThrow(/Invalid Zstd lookup key block/);
            }

            // Invalid/truncated encoder inputs (including trailing 0xe3 and invalid 2-hiragana continuation).
            expect(wasmEncode(new Uint8Array([0xe3]))).toBe(-1);
            expect(wasmEncode(new Uint8Array([0xe3, 0x81]))).toBe(-1);
            expect(wasmEncode(new Uint8Array([0xe3, 0x81, 0x82, 0xe3]))).toBe(-1);
            expect(wasmEncode(new Uint8Array([0xe3, 0x81, 0x82, 0xe3, 0x81, 0x41]))).toBe(-1);
            expect(wasmEncode(new Uint8Array([0xe6, 0x97]))).toBe(-1);
            expect(wasmEncode(new Uint8Array([0xe6, 0x97, 0x41]))).toBe(-1);
            expect(wasmEncode(new Uint8Array([0xed, 0xa0, 0x80]))).toBe(-1);
            expect(wasmEncode(new Uint8Array([0xe0, 0x9f, 0x80]))).toBe(-1);
        } finally {
            registerNativeLookupIndexAccelerators(null);
        }
    });

    test('planSortedFcPairedBucketJobs matches paired reading/expression buckets and produces identical results via precomputedSortedFcColumns', async () => {
        const {readFile: readFsFile} = await import('node:fs/promises');
        const origFetch = globalThis.fetch;
        const stubFetch = async (/** @type {RequestInfo|URL} */ input) => {
            const url = input instanceof URL ? input : new URL(String(input));
            return url.protocol === 'file:' ? new Response(await readFsFile(url)) : origFetch(input);
        };
        globalThis.fetch = /** @type {typeof fetch} */ (stubFetch);
        const {registerNativeLookupIndexAccelerators} = await import('../ext/js/dictionary/term-lookup-index.js');
        const {createNativeSortedFcBucketExactQuerier, createNativeSortedFcColumnsQuerier, createNativeSortedFcBucketKeyExtractor} = await import('../ext/js/dictionary/term-lookup-native-validation.js');
        const valBytes = await readFsFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url));
        const {instance: vInst} = await WebAssembly.instantiate(valBytes, {});
        const queryBucket = createNativeSortedFcBucketExactQuerier(vInst);
        const queryColumns = createNativeSortedFcColumnsQuerier(vInst);
        const extractKeys = createNativeSortedFcBucketKeyExtractor(vInst);
        expect(queryBucket).not.toBeNull();
        expect(queryColumns).not.toBeNull();
        expect(extractKeys).not.toBeNull();
        if (queryBucket === null || queryColumns === null || extractKeys === null) { return; }
        await initializeTermContentZstd(void 0, {prewarmWorkers: false});
        registerNativeLookupIndexAccelerators({
            querySortedFcBucketExact: queryBucket,
            querySortedFcColumns: queryColumns,
            extractSortedFcKeysByLocalIds: extractKeys,
        });
        try {
            const encoder = new TextEncoder();
            const encodeBytes = (/** @type {string} */ s) => encoder.encode(s);
            /**
             * @param {string} prefix
             * @param {number} n
             * @returns {Uint8Array[]}
             */
            const makeBucketKeys = (prefix, n) => Array.from({length: n}, (_, i) => encodeBytes(`${prefix}_${String(i).padStart(3, '0')}_entry_padding_0123456789`));
            const bucket0Keys = makeBucketKeys('aaa', 32);
            const bucket1Keys = makeBucketKeys('bbb', 32);
            const allBuckets = [bucket0Keys, bucket1Keys];
            const bucketCount = allBuckets.length;
            const keyCount = bucket0Keys.length + bucket1Keys.length;
            const keyBytesLength = allBuckets.flat().reduce((sum, k) => sum + k.byteLength, 0);
            const encodeFcBucket = (/** @type {Uint8Array[]} */ keys) => {
                /** @type {number[]} */
                const out = [];
                for (let i = 0; i < keys.length; ++i) {
                    const key = keys[i];
                    let shared = 0;
                    if (i > 0) {
                        const prev = keys[i - 1];
                        const max = Math.min(prev.byteLength, key.byteLength, 255);
                        while (shared < max && prev[shared] === key[shared]) { ++shared; }
                    }
                    const suffixLen = key.byteLength - shared;
                    out.push(shared, suffixLen);
                    for (let p = shared; p < key.byteLength; ++p) { out.push(key[p]); }
                }
                return new Uint8Array(out);
            };
            const compBuckets = allBuckets.map((keys) => {
                const raw = encodeFcBucket(keys);
                const comp = compressTermContentZstd(raw, null, 1);
                return {rawLen: raw.byteLength, comp};
            });
            const firstKeysBytesLen = allBuckets.reduce((sum, keys) => sum + keys[0].byteLength, 0);
            const firstIdsOff = 8;
            const idsBytes = (((bucketCount + 1) * 2) + 3) & ~3;
            const firstByteOffsOff = firstIdsOff + idsBytes;
            const compOffsOff = firstByteOffsOff + ((bucketCount + 1) * 4);
            const rawLensOff = compOffsOff + ((bucketCount + 1) * 4);
            const firstKeysOff = rawLensOff + (bucketCount * 4);
            const payloadOff = firstKeysOff + ((firstKeysBytesLen + 3) & ~3);
            const totalComp = compBuckets.reduce((sum, c) => sum + c.comp.byteLength, 0);
            const storedKeyBytes = new Uint8Array(payloadOff + totalComp);
            const skView = new DataView(storedKeyBytes.buffer);
            skView.setUint32(0, bucketCount, true);
            skView.setUint32(4, firstKeysBytesLen, true);
            let keyIdCursor = 0;
            let fkOff = 0;
            let compOff = 0;
            for (let b = 0; b < bucketCount; ++b) {
                skView.setUint16(firstIdsOff + (b * 2), keyIdCursor, true);
                skView.setUint32(firstByteOffsOff + (b * 4), fkOff, true);
                skView.setUint32(compOffsOff + (b * 4), compOff, true);
                skView.setUint32(rawLensOff + (b * 4), compBuckets[b].rawLen, true);
                storedKeyBytes.set(allBuckets[b][0], firstKeysOff + fkOff);
                storedKeyBytes.set(compBuckets[b].comp, payloadOff + compOff);
                keyIdCursor += allBuckets[b].length;
                fkOff += allBuckets[b][0].byteLength;
                compOff += compBuckets[b].comp.byteLength;
            }
            skView.setUint16(firstIdsOff + (bucketCount * 2), keyIdCursor, true);
            skView.setUint32(firstByteOffsOff + (bucketCount * 4), fkOff, true);
            skView.setUint32(compOffsOff + (bucketCount * 4), compOff, true);

            const rowCount = 64;
            const exprKeys = new Uint16Array(rowCount);
            const readKeys = new Uint16Array(rowCount);
            let readingPostingCount = 0;
            for (let r = 0; r < rowCount; ++r) {
                exprKeys[r] = r % bucket0Keys.length;
                readKeys[r] = bucket0Keys.length + (r % bucket1Keys.length);
                ++readingPostingCount;
            }
            const rawCols = new Uint8Array(rowCount * 4);
            const rcDv = new DataView(rawCols.buffer);
            for (let r = 0; r < rowCount; ++r) {
                const prevE = r === 0 ? 0 : exprKeys[r - 1];
                rcDv.setUint16(r * 2, (exprKeys[r] - prevE) & 0xffff, true);
                const prevR = r === 0 ? 0 : readKeys[r - 1];
                rcDv.setUint16((rowCount + r) * 2, (readKeys[r] - prevR + 65535) % 65535, true);
            }
            const compCols = compressTermContentZstd(rawCols, null, 1);
            const align4Local = (/** @type {number} */ n) => (n + 3) & ~3;
            const alignedKeyLen = align4Local(storedKeyBytes.byteLength);
            const alignedColsLen = align4Local(compCols.byteLength);
            const baseLength = 32 + alignedKeyLen + 4 + alignedColsLen;
            const payload = new Uint8Array(16 + baseLength);
            const pv = new DataView(payload.buffer);
            pv.setUint32(0, 0x37494c4d, true);
            pv.setUint32(4, 9, true);
            pv.setUint32(8, baseLength, true);
            pv.setUint32(12, 0, true);
            pv.setUint32(16, rowCount, true);
            pv.setUint32(20, keyCount, true);
            pv.setUint32(24, keyBytesLength, true);
            pv.setUint32(28, 9, true);
            pv.setUint32(32, 0, true);
            pv.setUint32(36, readingPostingCount, true);
            // UNIFORM_SEQUENCE(2) | U8_KEY_LENGTHS(8) | OMIT_DERIVED(32) | ZSTD_KEYS(128) | ZSTD_BASE_COLUMNS(256) | SORTED_FC_KEYS(512)
            pv.setUint32(40, 2 | 8 | 32 | 128 | 256 | 512, true);
            pv.setUint32(44, storedKeyBytes.byteLength, true);
            payload.set(storedKeyBytes, 48);
            pv.setUint32(48 + alignedKeyLen, compCols.byteLength, true);
            payload.set(compCols, 52 + alignedKeyLen);

            const qBytes = bucket0Keys[0];
            const exactQueryKeys = [{bytes: qBytes, hash: hashTermLookupKeyBytes(qBytes)}];
            const jobs = inspectPersistedTermLookupSortedFcZstdJobs(payload, exactQueryKeys, false);
            expect(jobs?.buckets).toHaveLength(1);
            expect(jobs?.buckets[0].bucketIndex).toBe(0);
            const b0Job = /** @type {NonNullable<typeof jobs>['buckets'][number]} */ (jobs?.buckets[0]);
            const b0Raw = decompressTermContentZstd(b0Job.src, null, {maxOutputSize: b0Job.maxOutputSize});
            /** @type {Map<number, Uint8Array>} */
            const predecodedBuckets = new Map([[0, b0Raw]]);
            const plan = planSortedFcPairedBucketJobs({
                payload,
                exactQueryKeys,
                predecodedBaseColumns: rawCols,
                predecodedBuckets,
                skipRowValidation: false,
            });
            expect(plan).not.toBeNull();
            expect(plan?.pairedBuckets).toHaveLength(1);
            expect(plan?.pairedBuckets[0].bucketIndex).toBe(1);
            const b1Job = /** @type {NonNullable<typeof plan>['pairedBuckets'][number]} */ (plan?.pairedBuckets[0]);
            const b1Raw = decompressTermContentZstd(b1Job.src, null, {maxOutputSize: b1Job.maxOutputSize});
            const expected = parseChecksummedPersistedTermLookupIndex(payload, null, null, exactQueryKeys);
            // A single routed key can read its paired bucket directly. Reuse
            // the decoded bytes on a repeat query without a separate planning pass.
            const onDemand = new Map(predecodedBuckets);
            for (let i = 0; i < 2; ++i) {
                const previous = onDemand.get(1);
                const direct = parseChecksummedPersistedTermLookupIndex(payload, null, null, exactQueryKeys, {
                    predecodedZstdBaseColumns: rawCols,
                    predecodedSortedFcBuckets: onDemand,
                });
                expect(direct.exactOnlyMatches).toEqual(expected.exactOnlyMatches);
                expect(direct.exactMatchedRows).toEqual(expected.exactMatchedRows);
                if (i === 0) {
                    expect(onDemand.get(1)).toEqual(b1Raw);
                } else {
                    expect(onDemand.get(1)).toBe(previous);
                }
                expect(onDemand.get(0)).toBe(b0Raw);
            }
            predecodedBuckets.set(1, b1Raw);
            const actual = parseChecksummedPersistedTermLookupIndex(payload, null, null, exactQueryKeys, {
                predecodedZstdBaseColumns: rawCols,
                predecodedSortedFcBuckets: predecodedBuckets,
                precomputedSortedFcColumns: plan?.precomputedColumns ?? null,
            });
            expect(actual.exactOnlyMatches).toEqual(expected.exactOnlyMatches);
            expect(actual.exactMatchedRows).toEqual(expected.exactMatchedRows);

            // A bucket hit in one chunk cannot replace missing input from the next.
            const chunks = new Uint8Array(payload.length * 2);
            chunks.set(payload);
            chunks.set(payload, payload.length);
            const bucketMatchCache = new Map();
            expect(checkPredecodedSortedFcBucketMatch(chunks.subarray(0, payload.length), exactQueryKeys, predecodedBuckets, bucketMatchCache)).toBe(true);
            expect(bucketMatchCache.size).toBe(1);
            const cachedPlan = (/** @type {Uint8Array} */ chunk) => planSortedFcPairedBucketJobs({
                payload: chunk,
                exactQueryKeys,
                predecodedBaseColumns: rawCols,
                predecodedBuckets: new Map(),
                bucketMatchCache,
                skipRowValidation: true,
            });
            expect(cachedPlan(chunks.subarray(0, payload.length))?.precomputedColumns?.hasMatch).toBe(true);
            expect(cachedPlan(chunks.subarray(payload.length))).toBeNull();

            // A reused query array does not make a different index interchangeable.
            const invalid = new Uint8Array(payload);
            new DataView(invalid.buffer).setUint32(36, readingPostingCount - 1, true);
            const parseInvalid = (/** @type {import('../ext/js/dictionary/term-lookup-index.js').PrecomputedSortedFcColumns|null} */ precomputedSortedFcColumns) => {
                return parseChecksummedPersistedTermLookupIndex(invalid, null, null, exactQueryKeys, {precomputedSortedFcColumns});
            };
            expect(() => parseInvalid(null)).toThrow(/Incomplete persisted term lookup posting rows/);
            expect(() => parseInvalid(plan?.precomputedColumns ?? null)).toThrow(/Incomplete persisted term lookup posting rows/);

            // A scan made with writer trust cannot stand in for strict validation.
            const trusted = planSortedFcPairedBucketJobs({
                payload: invalid,
                exactQueryKeys,
                predecodedBaseColumns: rawCols,
                predecodedBuckets,
                skipRowValidation: true,
            });
            expect(trusted?.precomputedColumns?.hasMatch).toBe(true);
            expect(() => parseInvalid(trusted?.precomputedColumns ?? null)).toThrow(/Incomplete persisted term lookup posting rows/);

            // Separate views of the same payload can reuse a plan without sharing result lists.
            const replay = parseChecksummedPersistedTermLookupIndex(payload.subarray(), null, null, exactQueryKeys, {
                predecodedZstdBaseColumns: rawCols,
                predecodedSortedFcBuckets: predecodedBuckets,
                precomputedSortedFcColumns: plan?.precomputedColumns ?? null,
            });
            expect(replay.exactOnlyMatches).toEqual(expected.exactOnlyMatches);
            expect(actual.exactOnlyMatches).toEqual(expected.exactOnlyMatches);
            expect(replay.exactOnlyMatches?.[0].expressionRows).not.toBe(actual.exactOnlyMatches?.[0].expressionRows);
        } finally {
            globalThis.fetch = origFetch;
            registerNativeLookupIndexAccelerators(null);
        }
    });
});
