/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {describe, expect, test} from 'vitest';
import {decodeRawTermContentTokenBinary, isRawTermContentTokenBinary} from '../ext/js/dictionary/raw-term-content.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * @param {string} payload
 * @param {boolean} [shared]
 * @returns {Uint8Array}
 */
function wire(payload, shared = false) {
    const bytes = encoder.encode(`MBR9"rule"\0"definition"\0"term"\0${payload}`);
    if (!shared) { return bytes; }
    const buffer = new WebAssembly.Memory({initial: 1, maximum: 1, shared: true}).buffer;
    const view = new Uint8Array(buffer, 17, bytes.byteLength);
    view.set(bytes);
    return view;
}

/**
 * @param {string[]} tokens
 * @param {boolean} multiple
 * @returns {string}
 */
function glossary(tokens, multiple) {
    const leaves = tokens.map((token) => `{"content":${token},"tag":"li"}`).join(',');
    const content = multiple ? `[${leaves}]` : leaves;
    return `[{"content":{"content":${content},"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]`;
}

describe('compact token glossary lists', () => {
    test.each([false, true])('preserves exact original JSON tokens, shared=%s', (shared) => {
        const tokens = ['"first"', '""', '"日本語"', '"a\\u0000b"', '"\\ud800"', '"\\u65e5\\u672c"', JSON.stringify('a\\b"c'), '"\\n\\t\\r\\b\\f"', '"\ufeffinside"'];
        for (const multiple of [false, true]) {
            const selected = multiple ? tokens : [tokens[4]];
            const bytes = wire(`${multiple ? 'm' : 's'}${selected.join('\0')}`, shared);
            expect(isRawTermContentTokenBinary(bytes)).toBe(true);
            const result = decodeRawTermContentTokenBinary(bytes, decoder);
            expect(result).toEqual({rules: 'rule', definitionTags: 'definition', termTags: 'term', glossaryJson: glossary(selected, multiple)});
            expect(JSON.parse(result?.glossaryJson ?? '')).toEqual(JSON.parse(glossary(selected, multiple)));
        }
    });

    test('distinguishes a single leaf object from a one-element array', () => {
        const single = decodeRawTermContentTokenBinary(wire('s"one"'), decoder);
        const array = decodeRawTermContentTokenBinary(wire('m"one"'), decoder);
        expect(single?.glossaryJson).toBe(glossary(['"one"'], false));
        expect(array?.glossaryJson).toBe(glossary(['"one"'], true));
        expect(single?.glossaryJson).not.toBe(array?.glossaryJson);
    });

    test.each([
        '',
        's',
        'm',
        'x"value"',
        's"a"\0"b"',
        'm"a"\0',
        'm\0"b"',
        'mnull',
        'm[]',
        'm{}',
        'm1',
        'mtrue',
        's"a\nb"',
        's"\\q"',
        's"a"b"',
        's"a" ,"extra":"b"',
        's "a"',
        's"a" ',
    ])('rejects malformed compact framing or non-string tokens: %j', (payload) => {
        expect(decodeRawTermContentTokenBinary(wire(payload), decoder)).toBeNull();
    });

    test('keeps ordinary MBR6 content byte spelling unchanged', () => {
        const original = '[ "plain", {"type":"structured-content","content":"any shape"} ]';
        const bytes = encoder.encode(`MBR6"rule"\0"definition"\0"term"\0${original}`);
        expect(decodeRawTermContentTokenBinary(bytes, decoder)?.glossaryJson).toBe(original);
    });

    test.each([0x37, 0x38])('rejects prototype token version %i and malformed field framing', (version) => {
        const bytes = wire('s"meaning"');
        bytes[3] = version;
        expect(isRawTermContentTokenBinary(bytes)).toBe(false);
        expect(decodeRawTermContentTokenBinary(bytes, decoder)).toBeNull();
        expect(decodeRawTermContentTokenBinary(encoder.encode('MBR9"rule"\0"definition"\0'), decoder)).toBeNull();
    });
});
