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

        const contentFirstPayload = new Uint8Array([
            ...prefix,
            0x03,
            0x02,
            0x03,
            ...textEncoder.encode('Japan"'),
            0x08,
            ...textEncoder.encode(']'),
            0x06,
            0x07,
        ]);
        const decodedContentFirst = decodeRawTermContentTokenBinary(contentFirstPayload, decoder);
        expect(decodedContentFirst?.glossaryJson).toBe(
            '[{"content":[{"content":"Japan","tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]',
        );

        const spacedExtPayload = new Uint8Array([
            ...prefix,
            0x04,
            0x01,
            0x06,
            0x1f,
            0x20,
            ...textEncoder.encode(', '),
            0x08,
            0x0b,
            0x04,
            ...textEncoder.encode('Japan"}}]}'),
            ...textEncoder.encode(', '),
            0x07,
            0x12,
            ...textEncoder.encode('1000000", "content": "JMdict"}}]}]'),
        ]);
        const decodedSpacedExt = decodeRawTermContentTokenBinary(spacedExtPayload, decoder);
        expect(decodedSpacedExt?.glossaryJson).toBe(
            '[{"type": "structured-content", "content": [{"tag": "div", "data": {"content": "sense-group"}, "content": [{"tag": "span", "title": "noun (common) (futsuumeishi)", "data": {"class": "tag", "code": "n", "content": "part-of-speech-info"}, "content": "noun"}, {"tag": "div", "data": {"content": "sense"}, "content": {"tag": "ul", "data": {"content": "glossary"}, "content": {"tag": "li", "content": "Japan"}}]}, {"tag": "div", "data": {"content": "attribution"}, "content": {"tag": "a", "href": "https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=1000000", "content": "JMdict"}}]}]',
        );

        const compactExtPayload = new Uint8Array([
            ...prefix,
            0x05,
            0x01,
            0x04,
            ...textEncoder.encode('plural"}]},'),
            0x06,
            ...textEncoder.encode('"Example text."}]}}]}'),
            ...textEncoder.encode(','),
            0x0c,
            ...textEncoder.encode('dictionary","content":"Wiktionary"'),
            0x18,
            ...textEncoder.encode('d/di/dictionary.html","content":"Kaikki"}'),
            ...textEncoder.encode(']}'),
            ...textEncoder.encode(','),
            0x1f,
            0x20,
            ...textEncoder.encode('"Ex 2"}]}}]}'),
            ...textEncoder.encode(','),
            0x1f,
            0x3e,
            ...textEncoder.encode('en","content":"ok"}]'),
            ...textEncoder.encode('}]'),
        ]);
        const decodedCompactExt = decodeRawTermContentTokenBinary(compactExtPayload, decoder);
        expect(decodedCompactExt?.glossaryJson).toBe(
            '[{"type":"structured-content","content":[{"tag":"div","data":{"content":"preamble"},"content":[{"tag":"details","data":{"content":"details-entry-Grammar"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Grammar"},{"tag":"div","data":{"content":"Grammar-content"},"content":"plural"}]},{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"1 example"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":["Example text."}]}}]},{"tag":"div","data":{"content":"backlink"},"content":[{"tag":"a","href":"https://en.wiktionary.org/wiki/dictionary","content":"Wiktionary"}," | ",{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/d/di/dictionary.html","content":"Kaikki"}]},{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"2 examples"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":["Ex 2"}]}}]},{"tag":"div","lang":"en","content":"ok"}]}]',
        );

        const truncatedToken = new Uint8Array([...prefix, 0x01]);
        expect(decodeRawTermContentTokenBinary(truncatedToken, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x01, 0x00]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x02, 0x00]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x03, 0x00]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x04, 0x00]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x04, 0x1f]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x04, 0x1f, 0x1f]), 0, 3, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x04, 0x1f, 0x5c]), 0, 3, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x04, 0x1f, 0x7f]), 0, 3, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x00]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x1f]), 0, 3, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x5f]), 0, 3, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x01, 0x1a]), 0, 2, decoder)).toBe('{"content":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x02, 0x1f]), 0, 2, decoder)).toBe('{"tag": "img", "path": "');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x03, 0x16]), 0, 2, decoder)).toBe(',"data":{"content":"references"},"lang":"en","style":{"listStyleType":"\'➡️ \'"},"tag":"ul"}');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x04, 0x1f, 0x21]), 0, 3, decoder)).toBe('{"tag": "td", "data": {"class": "form-valid"}, "content": {"tag": "span", "title": "valid form/reading combination"}}');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x04, 0x1f, 0x42]), 0, 3, decoder)).toBe('", "width": 80, "height": 100, "sizeUnits": "px", "collapsible": false, "collapsed": false, "background": false}');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x04, 0x1f, 0x56]), 0, 3, decoder)).toBe('"}, "data": {"content": "sense"}, "content": [');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x06]), 0, 2, decoder)).toBe('{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"1 example"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":[');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x3a]), 0, 3, decoder)).toBe('{"tag":"img","path":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x3f]), 0, 3, decoder)).toBe('","data":{"content":"tag","category":"topic"},"content":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x47]), 0, 3, decoder)).toBe('","data":{"content":"tag","category":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x48]), 0, 3, decoder)).toBe('#English","content":"Wiktionary"}," | ",{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x49]), 0, 3, decoder)).toBe('.html","content":"Kaikki"}]}');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x4a]), 0, 3, decoder)).toBe('{"tag":"span","style":{"background":"#2196F3","color":"white","padding":"2px 6px","borderRadius":"3px","fontSize":"0.85em","marginTop":"4px"},"content":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x05, 0x1f, 0x5e]), 0, 3, decoder)).toBe('{"tag":"span","style":{"fontWeight":"normal","fontSize":"0.6em","verticalAlign":"super"},"data":{"name":"ルビG"},"content":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x00]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f]), 0, 2, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f, 0x1f]), 0, 3, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f, 0x30]), 0, 3, decoder)).toBeNull();
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x01]), 0, 2, decoder)).toBe('[{"content":{"content":[{"content":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x0c]), 0, 2, decoder)).toBe(',"tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f, 0x20]), 0, 3, decoder)).toBe(',"tag":"span"}');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f, 0x26]), 0, 3, decoder)).toBe('&wildcards=off"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f, 0x27]), 0, 3, decoder)).toBe('\\u0026wildcards=off","lang":"ja","tag":"a"}');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f, 0x28]), 0, 3, decoder)).toBe('\\u0026wildcards=off"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f, 0x29]), 0, 3, decoder)).toBe('{"content":["see: ",{"content":"');
        expect(decodeRawTermContentTokenGlossaryJson(new Uint8Array([0x06, 0x1f, 0x2c]), 0, 3, decoder)).toBe(',"lang":"ja"');
    });
});
