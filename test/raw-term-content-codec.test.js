/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {describe, expect, test} from 'vitest';
import {
    decodeRawTermContentHeader,
    decodeRawTermContentSharedGlossaryHeader,
    decodeRawTermContentTokenBinary,
    decodeRawTermContentTokenGlossaryJson,
    decodeRawTermContentTokenHeader,
    encodeRawTermContentBinary,
    encodeRawTermContentSharedGlossaryBinary,
    isRawTermContentBinary,
    isValidRawTermContentBinary,
} from '../ext/js/dictionary/raw-term-content.js';

const textEncoder = new TextEncoder();
const glossaryBytes = textEncoder.encode('["meaning"]');

/**
 * @param {string[]} rawTokens
 * @returns {Uint8Array}
 */
function createTokenWire(rawTokens) {
    return textEncoder.encode(`MBR6${rawTokens.join('\0')}\0["meaning"]`);
}

describe('raw term content string identity', () => {
    /**
     * @param {'raw-v2'|'raw-v3'} format
     * @param {[string, string, string]} tags
     * @returns {(decoder: TextDecoder) => {rules: string, definitionTags: string, termTags: string}|null}
     */
    function createDecode(format, tags) {
        if (format === 'raw-v2') {
            const bytes = encodeRawTermContentBinary(
                tags[0],
                tags[1],
                tags[2],
                glossaryBytes,
                textEncoder,
            );
            return (decoder) => decodeRawTermContentHeader(bytes, decoder);
        }
        const bytes = encodeRawTermContentSharedGlossaryBinary(
            tags[0],
            tags[1],
            tags[2],
            123,
            glossaryBytes.length,
            textEncoder,
        );
        return (decoder) => decodeRawTermContentSharedGlossaryHeader(bytes, decoder);
    }

    test.each(['raw-v2', 'raw-v3'])(
        '%s preserves leading U+FEFF tag characters for either decoder BOM policy',
        (format) => {
            const tags = /** @type {[string, string, string]} */ (['\ufeffrule', '\ufeff\ufeffdefinition', '\ufeff']);
            const decode = createDecode(/** @type {'raw-v2'|'raw-v3'} */ (format), tags);
            for (const ignoreBOM of [false, true]) {
                expect(decode(new TextDecoder('utf-8', {ignoreBOM}))).toMatchObject({
                    rules: tags[0],
                    definitionTags: tags[1],
                    termTags: tags[2],
                });
            }
        },
    );

    test('token fields preserve literal leading U+FEFF characters', () => {
        const tags = ['\ufeffrule', '\ufeff\ufeffdefinition', '\ufeff'];
        const bytes = createTokenWire(tags.map((value) => JSON.stringify(value)));
        for (const ignoreBOM of [false, true]) {
            expect(decodeRawTermContentTokenHeader(bytes, new TextDecoder('utf-8', {ignoreBOM}))).toMatchObject({
                rules: tags[0],
                definitionTags: tags[1],
                termTags: tags[2],
            });
        }
    });

    test.each([
        '"a"b"',
        '"a\nb"',
        '"a\tb"',
        `"a${String.fromCharCode(1)}b"`,
    ])('token fields reject malformed unescaped JSON string content %j', (malformed) => {
        for (let field = 0; field < 3; ++field) {
            const tokens = ['"rule"', '"definition"', '"term"'];
            tokens[field] = malformed;
            expect(decodeRawTermContentTokenHeader(createTokenWire(tokens), new TextDecoder())).toBeNull();
        }
    });
});


describe('raw term content structural validation', () => {
    test('accepts a complete ordinary raw-content payload', () => {
        const bytes = encodeRawTermContentBinary('rule', 'definition', 'term', glossaryBytes, textEncoder);
        expect(isRawTermContentBinary(bytes)).toBe(true);
        expect(isValidRawTermContentBinary(bytes)).toBe(true);
    });

    test('rejects raw magic with inconsistent length metadata', () => {
        const bytes = encodeRawTermContentBinary('rule', 'definition', 'term', glossaryBytes, textEncoder);
        const malformed = Uint8Array.from(bytes);
        const view = new DataView(malformed.buffer, malformed.byteOffset, malformed.byteLength);
        view.setUint32(16, view.getUint32(16, true) + 1, true);

        expect(isRawTermContentBinary(malformed)).toBe(true);
        expect(isValidRawTermContentBinary(malformed)).toBe(false);
        expect(decodeRawTermContentHeader(malformed, new TextDecoder())).toBeNull();
    });

    test('rejects truncated raw payloads even when the magic and header remain intact', () => {
        const bytes = encodeRawTermContentBinary('rule', 'definition', 'term', glossaryBytes, textEncoder);
        const malformed = bytes.subarray(0, bytes.byteLength - 1);

        expect(isRawTermContentBinary(malformed)).toBe(true);
        expect(isValidRawTermContentBinary(malformed)).toBe(false);
    });

    test('decodes compact and spaced tokenized raw-v6 glossaries and rejects malformed control codes', () => {
        const decoder = new TextDecoder();
        const prefix = textEncoder.encode('MBR6"v5"\0"n"\0""\0');
        const compactPayload = new Uint8Array([
            ...prefix,
            0x01,
            0x01,
            0x03,
            ...textEncoder.encode('sense"'),
            0x17,
            0x0f,
            ...textEncoder.encode('日本"}]}]}]'),
        ]);
        const decodedCompact = decodeRawTermContentTokenBinary(compactPayload, decoder);
        expect(decodedCompact).toStrictEqual({
            rules: 'v5',
            definitionTags: 'n',
            termTags: '',
            glossaryJson: '[{"type":"structured-content","content":[{"tag":"div","data":{"content":"sense"},"content":[{"tag":"li","content":"日本"}]}]}]',
        });

        const spacedPayload = new Uint8Array([
            ...prefix,
            0x02,
            0x01,
            0x03,
            ...textEncoder.encode('sense"'),
            0x15,
            0x07,
            ...textEncoder.encode('日本"}]}]}]'),
        ]);
        const decodedSpaced = decodeRawTermContentTokenBinary(spacedPayload, decoder);
        expect(decodedSpaced?.glossaryJson).toBe(
            '[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "sense"}, "content": [{"tag": "li", "content": "日本"}]}]}]',
        );

        const truncatedToken = new Uint8Array([...prefix, 0x01]);
        expect(decodeRawTermContentTokenBinary(truncatedToken, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x01, 0x00]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x02, 0x00]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x01, 0x1a]), 0, 2, decoder)).toBe('{"content":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x02, 0x1f]), 0, 2, decoder)).toBe('{"tag": "img", "path": "');
    });
});
