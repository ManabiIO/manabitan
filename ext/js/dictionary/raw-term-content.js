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

import {parseJson} from '../core/json.js';

const RAW_TERM_CONTENT_MAGIC = new Uint8Array([0x4d, 0x42, 0x52, 0x31]);
const RAW_TERM_CONTENT_HEADER_BYTES = 20;
const RAW_TERM_CONTENT_SHARED_GLOSSARY_MAGIC = new Uint8Array([0x4d, 0x42, 0x52, 0x32]);
const RAW_TERM_CONTENT_SHARED_GLOSSARY_HEADER_BYTES = 28;
const RAW_TERM_CONTENT_BLOCK_REFERENCE_MAGIC = new Uint8Array([0x4d, 0x42, 0x52, 0x35]);
const RAW_TERM_CONTENT_BLOCK_REFERENCE_MAGIC_U32 = 0x3552424d;
const RAW_TERM_CONTENT_TOKEN_MAGIC = new Uint8Array([0x4d, 0x42, 0x52, 0x36]);
const RAW_TERM_CONTENT_TOKEN_HEADER_BYTES = 4;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_MARKER = 0x01;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_SPACED_MARKER = 0x02;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_CONTENT_FIRST_MARKER = 0x03;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_SPACED_EXT_MARKER = 0x04;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_EXT_MARKER = 0x05;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_CONTENT_FIRST_EXT_MARKER = 0x06;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_WTY_V2_MARKER = 0x08;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_INFLECTION_MARKER = 0x0b;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_INFLECTION_RELATIVE_MARKER = 0x0c;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_WTY_V2_RELATIVE_MARKER = 0x0e;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_ESCAPE = 0x1f;
const RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_BASE = 0x20;
/** @type {TextEncoder|null} */
let sharedTextEncoder = null;
/** @returns {TextEncoder} */
function getSharedTextEncoder() {
    if (sharedTextEncoder === null) { sharedTextEncoder = new TextEncoder(); }
    return sharedTextEncoder;
}
const WTY_V2_TOK_GRAMMAR_ROOT = 0x01;
const WTY_V2_TOK_BACKLINK_PREFIX = 0x0c;
const WTY_V2_TOK_BACKLINK_AUTO = 0x16;
const WTY_V2_TOK_BACKLINK_SLUG_TAIL = 0x17;
const WTY_V2_TOK_WORD_ECHO = 0x18;
const WTY_V2_TOK_STEM_ECHO = 0x19;
const U32_RANGE = 0x100000000;
const JSON_TOKEN_INLINE_SCAN_MAX_BYTES = 64;

/**
 * Builds dense 32-entry lookup tables for RFC-8259 control-byte JSON tokens.
 * @param {Array<[number, string]>} entries
 * @returns {{bytes: Array<Uint8Array|null>, lengths: Uint16Array}}
 */
function buildGlossaryTokenTable(entries) {
    const encoder = new TextEncoder();
    /** @type {Array<Uint8Array|null>} */
    const bytes = new Array(32).fill(null);
    const lengths = new Uint16Array(32);
    for (const [code, text] of entries) {
        const encoded = encoder.encode(text);
        bytes[code] = encoded;
        lengths[code] = encoded.byteLength;
    }
    return {bytes, lengths};
}

const COMPACT_GLOSSARY_TOKEN_TABLE = buildGlossaryTokenTable([
    [0x01, '[{"type":"structured-content","content":['],
    [0x02, '[{"type":"structured-content","content":'],
    [0x03, '{"tag":"div","data":{"content":"'],
    [0x04, '{"tag":"details","data":{"content":"'],
    [0x05, '{"tag":"summary","data":{"content":"'],
    [0x06, '{"tag":"span","data":{"content":"'],
    [0x07, '{"tag":"div","content":['],
    [0x08, '{"tag":"li","content":['],
    [0x0b, '{"tag":"ul","content":['],
    [0x0c, '{"tag":"ol","content":['],
    [0x0e, '{"tag":"span","content":'],
    [0x0f, '{"tag":"li","content":"'],
    [0x10, '{"tag":"div","content":"'],
    [0x11, '{"tag":"a","href":"?query='],
    [0x12, '{"tag":"a","href":"'],
    [0x13, '{"tag":"span","title":"'],
    [0x14, '{"tag":"span","style":{'],
    [0x15, '{"tag":"span","lang":"'],
    [0x16, '{"tag":"'],
    [0x17, '},"content":['],
    [0x18, '},"content":"'],
    [0x19, '},"content":'],
    [0x1a, '{"content":"'],
    [0x1b, '{"tag":"ol","data":{"content":"'],
    [0x1c, '{"tag":"li","data":{"content":"'],
    [0x1d, '{"tag":"ul","data":{"content":"'],
    [0x1e, '{"tag":"div","style":{'],
    [0x1f, '{"type":"'],
]);

const SPACED_GLOSSARY_TOKEN_TABLE = buildGlossaryTokenTable([
    [0x01, '[{"type": "structured-content", "content": ['],
    [0x02, '[{"type": "structured-content", "content": '],
    [0x03, '{"tag": "div", "data": {"content": "'],
    [0x04, '{"tag": "ul", "data": {"content": "'],
    [0x05, '{"tag": "span", "data": {"content": "'],
    [0x06, '{"tag": "div", "content": ['],
    [0x07, '{"tag": "li", "content": "'],
    [0x08, '{"tag": "li", "content": ['],
    [0x0b, '{"tag": "ruby", "content": ['],
    [0x0c, '{"tag": "rt", "content": "'],
    [0x0e, '{"tag": "span", "title": "'],
    [0x0f, '{"tag": "span", "lang": "'],
    [0x10, '{"tag": "span", "content": '],
    [0x11, '{"tag": "span", "style": {'],
    [0x12, '{"tag": "a", "href": "'],
    [0x13, '{"tag": "div", "style": {'],
    [0x14, '{"tag": "'],
    [0x15, '}, "content": ['],
    [0x16, '}, "content": "'],
    [0x17, '}, "content": '],
    [0x18, '{"class": "'],
    [0x19, '{"tag": "div", "data": {"class": "'],
    [0x1a, '{"content": "'],
    [0x1b, '{"tag": "td", "data": {"class": "'],
    [0x1c, '{"tag": "ul", "content": ['],
    [0x1d, '{"tag": "th", "content": "'],
    [0x1e, '{"tag": "div", "lang": "'],
    [0x1f, '{"tag": "img", "path": "'],
]);

const CONTENT_FIRST_GLOSSARY_TOKEN_TABLE = buildGlossaryTokenTable([
    [0x01, '[{"content":{'],
    [0x02, '[{"content":['],
    [0x03, '{"content":"'],
    [0x04, '{"content":{'],
    [0x05, '{"content":['],
    [0x06, ',"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"}'],
    [0x07, ',"type":"structured-content"}]'],
    [0x08, ',"tag":"li"}'],
    [0x0b, ',"tag":"ul"}'],
    [0x0c, ',"tag":"span"}'],
    [0x0e, ',"tag":"td"}'],
    [0x0f, ',"tag":"th"}'],
    [0x10, ',"tag":"tr"}'],
    [0x11, ',"lang":"ja","tag":"a"}'],
    [0x12, ',"href":"?query='],
    [0x13, ',"style":{"textAlign":"center"},"tag":"th"}'],
    [0x14, ',"style":{"textAlign":"center"},"tag":"td"}'],
    [0x15, ',"style":{"textAlign":"left"},"tag":"td"}'],
    [0x16, ',"data":{"content":"references"},"lang":"en","style":{"listStyleType":"\'➡️ \'"},"tag":"ul"}'],
    [0x17, ',"data":{"content":"refGlosses"},"style":{"fontSize":"65%","verticalAlign":"middle"},"tag":"span"}'],
    [0x18, ',"data":{"content":"formsTable"},"tag":"table"}'],
    [0x19, ',"data":{"content":"notes"},"lang":"en","style":{"listStyleType":"\'📝 \'"},"tag":"ul"}'],
    [0x1a, ',"data":{"content":"sourceLanguages"},"lang":"en","style":{"listStyleType":"\'🌐 \'"},"tag":"ul"}'],
    [0x1b, ',"data":{"content":"'],
    [0x1c, ',"lang":"en","style":{"listStyleType":"'],
    [0x1d, ',"style":{"fontSize":"130%"}'],
    [0x1e, ',"style":{"'],
    [0x1f, ',"tag":"a"}'],
]);

const CONTENT_FIRST_EXT_GLOSSARY_TOKEN_TABLE = buildGlossaryTokenTable([
    [0x01, '[{"content":{"content":[{"content":"'],
    [0x02, '[{"content":{"content":{"content":"'],
    [0x03, '{"content":"'],
    [0x04, '{"content":{'],
    [0x05, '{"content":['],
    [0x06, ',"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"}'],
    [0x07, ',"type":"structured-content"}]'],
    [0x08, ',"tag":"li"}'],
    [0x0b, ',"tag":"li"},{"content":"'],
    [0x0c, ',"tag":"li"}],"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]'],
    [0x0e, ',"tag":"li"},"data":{"content":"glossary"},"lang":"en","style":{"listStyleType":"circle"},"tag":"ul"},"type":"structured-content"}]'],
    [0x0f, '[{"content":{'],
    [0x10, '[{"content":['],
    [0x11, ',"lang":"ja","tag":"a"}'],
    [0x12, ',"href":"?query='],
    [0x13, ',"style":{"textAlign":"center"},"tag":"th"}'],
    [0x14, ',"style":{"textAlign":"center"},"tag":"td"}'],
    [0x15, ',"style":{"textAlign":"left"},"tag":"td"}'],
    [0x16, ',"data":{"content":"references"},"lang":"en","style":{"listStyleType":"\'➡️ \'"},"tag":"ul"}'],
    [0x17, ',"data":{"content":"refGlosses"},"style":{"fontSize":"65%","verticalAlign":"middle"},"tag":"span"}'],
    [0x18, ',"data":{"content":"formsTable"},"tag":"table"}'],
    [0x19, ',"data":{"content":"notes"},"lang":"en","style":{"listStyleType":"\'📝 \'"},"tag":"ul"}'],
    [0x1a, ',"data":{"content":"sourceLanguages"},"lang":"en","style":{"listStyleType":"\'🌐 \'"},"tag":"ul"}'],
    [0x1b, ',"data":{"content":"'],
    [0x1c, ',"lang":"en","style":{"listStyleType":"'],
    [0x1d, ',"tag":"ul"}'],
    [0x1e, ',"style":{"'],
]);

const CONTENT_FIRST_EXT_GLOSSARY_TOKEN_TABLE_2 = buildGlossaryExtTokenTable([
    /* 0x20 */ ',"tag":"span"}',
    /* 0x21 */ ',"tag":"td"}',
    /* 0x22 */ ',"tag":"th"}',
    /* 0x23 */ ',"tag":"tr"}',
    /* 0x24 */ ',"tag":"a"}',
    /* 0x25 */ ',"style":{"fontSize":"130%"}',
    /* 0x26 */ '&wildcards=off"',
    /* 0x27 */ '\\u0026wildcards=off","lang":"ja","tag":"a"}',
    /* 0x28 */ '\\u0026wildcards=off"',
    /* 0x29 */ '{"content":["see: ",{"content":"',
    /* 0x2a */ '{"content":{"content":["see: ",{"content":"',
    /* 0x2b */ ',"style":{"textAlign":"left"}',
    /* 0x2c */ ',"lang":"ja"',
    /* 0x2d */ ',"lang":"en"',
    /* 0x2e */ ',"lang":"de"',
    /* 0x2f */ ',"lang":"fr"',
]);

const SPACED_EXT_GLOSSARY_TOKEN_TABLE = buildGlossaryTokenTable([
    [0x01, '[{"type": "structured-content", "content": ['],
    [0x02, '[{"type": "structured-content", "content": '],
    [0x03, '{"tag": "ruby", "content": ['],
    [0x04, '{"tag": "li", "content": "'],
    [0x05, '{"tag": "rt", "content": "'],
    [0x06, '{"tag": "div", "data": {"content": "sense-group"}, "content": ['],
    [0x07, '{"tag": "div", "data": {"content": "attribution"}, "content": '],
    [0x08, '{"tag": "div", "data": {"content": "sense"}, "content": '],
    [0x0b, '{"tag": "ul", "data": {"content": "glossary"}, "content": '],
    [0x0c, '{"tag": "div", "data": {"content": "extra-info"}, "content": '],
    [0x0e, '{"tag": "div", "data": {"content": "forms"}, "content": ['],
    [0x0f, '{"tag": "div", "data": {"content": "example-sentence-a"}, "content": {'],
    [0x10, '{"tag": "div", "data": {"content": "example-sentence-b"}, "content": '],
    [0x11, '{"tag": "span", "data": {"content": "example-keyword"}, "content": '],
    [0x12, '{"tag": "a", "href": "https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q='],
    [0x13, '{"tag": "a", "href": "https://tatoeba.org/en/sentences/show/'],
    [0x14, '{"tag": "a", "href": "?query='],
    [0x15, '{"tag": "th", "content": "'],
    [0x16, '{"tag": "span", "title": "'],
    [0x17, '{"tag": "div", "data": {"content": "'],
    [0x18, '{"tag": "span", "data": {"content": "'],
    [0x19, '}, "content": "'],
    [0x1a, '}, "content": ['],
    [0x1b, '}, "content": '],
    [0x1c, '{"tag": "ul", "content": ['],
    [0x1d, '{"tag": "ol", "content": ['],
    [0x1e, '{"tag": "'],
]);

/**
 * Builds dense lookup tables for 2-byte escaped (`0x1f` + `0x20..0x5e`) glossary tokens.
 * @param {string[]} entries
 * @returns {{bytes: Uint8Array[], lengths: Uint16Array}}
 */
function buildGlossaryExtTokenTable(entries) {
    const encoder = new TextEncoder();
    const bytes = entries.map((text) => encoder.encode(text));
    const lengths = new Uint16Array(entries.length);
    for (let i = 0; i < bytes.length; ++i) {
        lengths[i] = bytes[i].byteLength;
    }
    return {bytes, lengths};
}

const SPACED_EXT_GLOSSARY_TOKEN_TABLE_2 = buildGlossaryExtTokenTable([
    /* 0x20 */ '{"tag": "span", "title": "noun (common) (futsuumeishi)", "data": {"class": "tag", "code": "n", "content": "part-of-speech-info"}, "content": "noun"}',
    /* 0x21 */ '{"tag": "td", "data": {"class": "form-valid"}, "content": {"tag": "span", "title": "valid form/reading combination"}}',
    /* 0x22 */ '{"tag": "span", "title": "spelling and reading variants", "data": {"class": "tag", "content": "forms-label"}, "content": "forms"}',
    /* 0x23 */ '{"tag": "td", "data": {"class": "form-rare"}, "content": {"tag": "span", "title": "rarely used form"}}',
    /* 0x24 */ '{"tag": "div", "data": {"content": "xref-glossary"}, "content": "',
    /* 0x25 */ '{"tag": "div", "data": {"content": "xref-content"}, "content": [',
    /* 0x26 */ '{"tag": "div", "data": {"class": "extra-box", "content": "xref"}, "content": [',
    /* 0x27 */ '{"tag": "div", "data": {"class": "extra-box", "content": "',
    /* 0x28 */ '{"tag": "div", "data": {"class": "',
    /* 0x29 */ '{"tag": "div", "content": [',
    /* 0x2a */ '{"tag": "div", "content": {',
    /* 0x2b */ '{"tag": "div", "style": {',
    /* 0x2c */ '{"tag": "div", "lang": "',
    /* 0x2d */ '{"tag": "li", "content": [',
    /* 0x2e */ '{"tag": "li", "data": {"content": "sense-group"}, "content": [',
    /* 0x2f */ '{"tag": "li", "data": {"content": "forms"}, "content": [',
    /* 0x30 */ '{"tag": "li", "style": {"listStyleType": "',
    /* 0x31 */ '{"tag": "span", "data": {"content": "attribution-footnote"}, "content": "',
    /* 0x32 */ '{"tag": "span", "lang": "en", ',
    /* 0x33 */ '{"tag": "span", "lang": "',
    /* 0x34 */ '{"tag": "span", "content": ',
    /* 0x35 */ '{"tag": "span", "style": {',
    /* 0x36 */ '{"tag": "a", "href": "',
    /* 0x37 */ '{"tag": "a", "lang": "ja", "href": "?query=',
    /* 0x38 */ '{"tag": "td", "data": {"class": "',
    /* 0x39 */ '{"tag": "tr", "data": {"content": "forms-header-row"}, "content": [{"tag": "th"}, ',
    /* 0x3a */ '{"tag": "tr", "content": [',
    /* 0x3b */ '{"tag": "table", "content": [',
    /* 0x3c */ '{"tag": "div", "style": {"fontWeight": "bold", "fontSize": "1.2em"}, "content": "',
    /* 0x3d */ '{"tag": "div", "style": {"fontStyle": "italic", "color": "#666", "marginBottom": "8px"}, "content": "',
    /* 0x3e */ '{"tag": "img", "path": "',
    /* 0x3f */ '{"tag": "span", "style": {"background": "#2196F3", "color": "white", "padding": "2px 6px", "borderRadius": "3px", "fontSize": "0.85em", "marginTop": "4px"}, "content": "',
    /* 0x40 */ '{"tag": "span", "style": {"background": "#FF9800", "color": "white", "padding": "2px 6px", "borderRadius": "3px", "fontSize": "0.85em", "marginTop": "4px"}, "content": "',
    /* 0x41 */ '{"tag": "span", "style": {"background": "#4CAF50", "color": "white", "padding": "2px 6px", "borderRadius": "3px", "fontSize": "0.85em", "marginTop": "4px"}, "content": "',
    /* 0x42 */ '", "width": 80, "height": 100, "sizeUnits": "px", "collapsible": false, "collapsed": false, "background": false}',
    /* 0x43 */ '", "content": "',
    /* 0x44 */ '", "content": [',
    /* 0x45 */ '", "data": {"class": "tag", "code": "',
    /* 0x46 */ '", "content": "part-of-speech-info"}, "content": "',
    /* 0x47 */ '", "content": "misc-info"}, "content": "',
    /* 0x48 */ '", "content": "field-info"}, "content": "',
    /* 0x49 */ '", "content": "dialect-info"}, "content": "',
    /* 0x4a */ '{"tag": "div", "content": {"tag": "div", "data": {"class": "extra-box", "content": "xref"}, "content": [',
    /* 0x4b */ '{"tag": "div", "content": {"tag": "div", "data": {"class": "extra-box", "content": "',
    /* 0x4c */ '{"tag": "div", "data": {"content": "example-sentence-a"}, "content": {"tag": "span", "lang": "ja", "content": [',
    /* 0x4d */ '{"tag": "div", "lang": "ja", "data": {"content": "redirect-glossary"}, "content": ["⟶", {"tag": "a", "href": "?query=',
    /* 0x4e */ '&wildcards=off&primary_reading=',
    /* 0x4f */ '", "content": "JMdict"}}]}]',
    /* 0x50 */ '{"tag": "span", "lang": "en", "data": {"content": "reference-label"}, "content": "',
    /* 0x51 */ '{"tag": "ul", "lang": "ja", "data": {"content": "sense-groups"}, "content": [',
    /* 0x52 */ '{"tag": "div", "data": {"class": "extra-label", "content": "',
    /* 0x53 */ '{"tag": "div", "data": {"class": "extra-content", "content": "',
    /* 0x54 */ '"}, "data": {"content": "sense-group"}, "content": [',
    /* 0x55 */ '{"tag": "span", "lang": "ja", "content": [',
    /* 0x56 */ '"}, "data": {"content": "sense"}, "content": [',
    /* 0x57 */ '"}, "data": {"content": "sense"}, "content": {',
    /* 0x58 */ '{"tag": "ul", "lang": "ja", "data": {"content": "sense-groups"}, "content": {',
    /* 0x59 */ '{"tag": "span", "data": {"class": "form-special"}, "content": "',
    /* 0x5a */ '{"tag": "th", "data": {"content": "forms-row-senses"}, "content": ',
    /* 0x5b */ '", "data": {"class": "form-special"}, "content": "',
]);

const COMPACT_EXT_GLOSSARY_TOKEN_TABLE = buildGlossaryTokenTable([
    [0x01, '[{"type":"structured-content","content":['],
    [0x02, '[{"type":"structured-content","content":'],
    [0x03, '{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":['],
    [0x04, '{"tag":"div","data":{"content":"preamble"},"content":[{"tag":"details","data":{"content":"details-entry-Grammar"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Grammar"},{"tag":"div","data":{"content":"Grammar-content"},"content":"'],
    [0x05, '{"tag":"details","data":{"content":"details-entry-Etymology"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Etymology"},{"tag":"div","data":{"content":"Etymology-content"},"content":"'],
    [0x06, '{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"1 example"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":['],
    [0x07, '{"tag":"li","content":[{"tag":"div","content":['],
    [0x08, '{"tag":"div","content":[{"tag":"div","data":{"content":"tags"},"content":['],
    [0x0b, '{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":['],
    [0x0c, '{"tag":"div","data":{"content":"backlink"},"content":[{"tag":"a","href":"https://en.wiktionary.org/wiki/'],
    [0x0e, '{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":['],
    [0x0f, '{"tag":"span","data":{"content":"bold-text"},"content":"'],
    [0x10, '{"tag":"span","title":"'],
    [0x11, '{"tag":"div","content":['],
    [0x12, '{"tag":"li","content":['],
    [0x13, '{"tag":"li","content":"'],
    [0x14, '{"tag":"div","data":{"content":"'],
    [0x15, '{"tag":"span","data":{"content":"'],
    [0x16, '{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/'],
    [0x17, '{"tag":"a","href":"'],
    [0x18, '}," | ",{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/'],
    [0x19, '},"content":"'],
    [0x1a, '},"content":['],
    [0x1b, '},"content":{'],
    [0x1c, '},"content":'],
    [0x1d, '{"tag":"div","style":{'],
    [0x1e, '{"tag":"'],
]);

const COMPACT_EXT_GLOSSARY_TOKEN_TABLE_2 = buildGlossaryExtTokenTable([
    /* 0x20 */ '{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"2 examples"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":[',
    /* 0x21 */ '{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"3 examples"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":[',
    /* 0x22 */ '{"tag":"details","data":{"content":"details-entry-Grammar"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Grammar"},{"tag":"div","data":{"content":"Grammar-content"},"content":"',
    /* 0x23 */ '{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"',
    /* 0x24 */ '{"tag":"details","data":{"content":"details-entry-',
    /* 0x25 */ '{"tag":"summary","data":{"content":"summary-entry"},"content":"',
    /* 0x26 */ '{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[',
    /* 0x27 */ '{"tag":"div","data":{"content":"example-sentence-c"},"lang":"en","content":"',
    /* 0x28 */ '{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":"',
    /* 0x29 */ '{"tag":"div","data":{"content":"preamble"},"content":[',
    /* 0x2a */ '{"tag":"div","data":{"content":"tags"},"content":[',
    /* 0x2b */ '{"tag":"div","data":{"content":"related-words"},"lang":"en","content":[',
    /* 0x2c */ '{"tag":"div","data":{"content":"synonyms"},"content":{"tag":"ul","data":{"content":"synonyms-list"},"content":[',
    /* 0x2d */ '{"tag":"div","data":{"content":"antonyms"},"content":{"tag":"ul","data":{"content":"antonyms-list"},"content":[',
    /* 0x2e */ '{"tag":"li","data":{"content":"synonym-item"},"content":"',
    /* 0x2f */ '{"tag":"li","data":{"content":"antonym-item"},"content":"',
    /* 0x30 */ '{"tag":"a","href":"https://en.wiktionary.org/wiki/',
    /* 0x31 */ '{"tag":"ul","content":[',
    /* 0x32 */ '{"tag":"ul","data":{"content":"',
    /* 0x33 */ '{"tag":"ruby","content":[',
    /* 0x34 */ '{"tag":"rt","content":"',
    /* 0x35 */ '{"tag":"span","style":{',
    /* 0x36 */ '{"tag":"span","lang":"',
    /* 0x37 */ '{"tag":"span","content":',
    /* 0x38 */ '{"tag":"div","style":{"fontWeight":"bold","fontSize":"1.2em"},"content":"',
    /* 0x39 */ '{"tag":"div","style":{"fontStyle":"italic","color":"#666","marginBottom":"8px"},"content":"',
    /* 0x3a */ '{"tag":"img","path":"',
    /* 0x3b */ '{"tag":"th","content":"',
    /* 0x3c */ '{"tag":"td","data":{"class":"',
    /* 0x3d */ '{"tag":"div","data":{"class":"',
    /* 0x3e */ '{"tag":"div","lang":"',
    /* 0x3f */ '","data":{"content":"tag","category":"topic"},"content":"',
    /* 0x40 */ '","data":{"content":"tag","category":"partOfSpeech"},"content":"',
    /* 0x41 */ '","data":{"content":"tag","category":"grammar"},"content":"',
    /* 0x42 */ '","data":{"content":"tag","category":"register"},"content":"',
    /* 0x43 */ '","data":{"content":"tag","category":"archaism"},"content":"',
    /* 0x44 */ '","data":{"content":"tag","category":"variety"},"content":"',
    /* 0x45 */ '","data":{"content":"tag","category":"usage"},"content":"',
    /* 0x46 */ '","data":{"content":"tag","category":"morphology"},"content":"',
    /* 0x47 */ '","data":{"content":"tag","category":"',
    /* 0x48 */ '#English","content":"Wiktionary"}," | ",{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/',
    /* 0x49 */ '.html","content":"Kaikki"}]}',
    /* 0x4a */ '{"tag":"span","style":{"background":"#2196F3","color":"white","padding":"2px 6px","borderRadius":"3px","fontSize":"0.85em","marginTop":"4px"},"content":"',
    /* 0x4b */ '{"tag":"span","style":{"background":"#FF9800","color":"white","padding":"2px 6px","borderRadius":"3px","fontSize":"0.85em","marginTop":"4px"},"content":"',
    /* 0x4c */ '{"tag":"span","style":{"background":"#4CAF50","color":"white","padding":"2px 6px","borderRadius":"3px","fontSize":"0.85em","marginTop":"4px"},"content":"',
    /* 0x4d */ '{"tag":"div","data":{"name":"解説部"},"content":{"tag":"div","data":{"name":"大語義"},"content":{"tag":"div","data":{"name":"準大語義"},"content":{"tag":"div","data":{"name":"中語義"},"content":',
    /* 0x4e */ '{"tag":"div","data":{"name":"語義G"},"content":',
    /* 0x4f */ '{"tag":"div","data":{"name":"準大語義"},"content":',
    /* 0x50 */ '{"tag":"div","data":{"name":"中語義"},"content":',
    /* 0x51 */ '{"tag":"div","data":{"name":"大語義"},"content":',
    /* 0x52 */ '{"tag":"div","data":{"name":"解説部"},"content":',
    /* 0x53 */ '{"tag":"div","data":{"name":"用例"},"content":',
    /* 0x54 */ '{"tag":"div","data":{"name":"',
    /* 0x55 */ '{"tag":"span","data":{"name":"アクセント"},"content":{"tag":"span","data":{"name":"accent"},"content":"',
    /* 0x56 */ '{"tag":"span","data":{"name":"見出部"},"content":',
    /* 0x57 */ '{"tag":"span","data":{"name":"語釈"},"content":"',
    /* 0x58 */ '{"tag":"span","data":{"name":"表記G"},"content":',
    /* 0x59 */ '{"tag":"span","data":{"name":"標準表記"},"content":',
    /* 0x5a */ '{"tag":"span","data":{"name":"',
    /* 0x5b */ '{"tag":"span","style":{"fontSize":"0.7em","verticalAlign":"super","marginRight":0.25,"marginLeft":0.25},"data":{"name":"アクセントG"},"content":',
    /* 0x5c */ '{"tag":"span","style":{"fontWeight":"bold"},"data":{"name":"見出仮名"},"content":',
    /* 0x5d */ '{"tag":"span","style":{"fontSize":"0.6em"},"data":{"name":"歴史仮名"},"content":"',
    /* 0x5e */ '{"tag":"span","style":{"fontWeight":"normal","fontSize":"0.6em","verticalAlign":"super"},"data":{"name":"ルビG"},"content":"',
]);

/** @type {{tokenTable: {bytes: Array<Uint8Array|null>, lengths: Uint16Array}, extTable: {bytes: Uint8Array[], lengths: Uint16Array}, backlinkOpenBytes: Uint8Array, backlinkMidBytes: Uint8Array, backlinkEndBytes: Uint8Array}|null} */
let cachedWtyV2Tables = null;
/** @type {{bytes: Uint8Array[], lengths: Uint16Array}|null} */
let cachedInflectionFormTable = null;

/**
 * Lazily builds WTY v2 (`0x08`) token tables so non-WTY workers pay no startup cost.
 * @returns {{tokenTable: {bytes: Array<Uint8Array|null>, lengths: Uint16Array}, extTable: {bytes: Uint8Array[], lengths: Uint16Array}, backlinkOpenBytes: Uint8Array, backlinkMidBytes: Uint8Array, backlinkEndBytes: Uint8Array}}
 */
function getWtyV2Tables() {
    if (cachedWtyV2Tables !== null) { return cachedWtyV2Tables; }
    const encoder = new TextEncoder();
    const tokenTable = buildGlossaryTokenTable([
        [0x01, '[{"type":"structured-content","content":[{"tag":"div","content":[{"tag":"div","data":{"content":"preamble"},"content":[{"tag":"details","data":{"content":"details-entry-Grammar"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Grammar"},{"tag":"div","data":{"content":"Grammar-content"},"content":"'],
        [0x02, '[{"type":"structured-content","content":['],
        [0x03, '{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":['],
        [0x04, '{"tag":"details","data":{"content":"details-entry-Etymology"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Etymology"},{"tag":"div","data":{"content":"Etymology-content"},"content":"'],
        [0x05, '{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"1 example"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":['],
        [0x06, '{"tag":"li","content":[{"tag":"div","content":['],
        [0x07, '"},"'],
        [0x08, '{"tag":"div","data":{"content":"tags"},"content":['],
        [0x0b, '{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":['],
        [0x0c, '{"tag":"div","data":{"content":"backlink"},"content":[{"tag":"a","href":"https://en.wiktionary.org/wiki/'],
        [0x0e, '{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":['],
        [0x0f, '{"tag":"span","data":{"content":"bold-text"},"content":"'],
        [0x10, '{"tag":"span","title":"'],
        [0x11, '{"tag":"div","content":['],
        [0x12, '{"tag":"li","content":['],
        [0x13, '{"tag":"div","data":{"content":"'],
        [0x14, '{"tag":"span","data":{"content":"'],
        [0x15, '{"tag":"'],
        // 0x16 = dynamic auto backlink+close from <word>
        // 0x17 = dynamic kaikki tail+close from <slug> after last 0x0c
        // 0x18 = dynamic <word> echo
        // 0x19 = dynamic <word[:-1]> stem echo
        [0x1a, '"]}]}}]}]}]},'],
        [0x1b, '"}]}]}]},'],
        [0x1c, '"]}]}]},'],
        [0x1d, '"}]},'],
        [0x1e, '"]}]},'],
    ]);
    const extTable = buildGlossaryExtTokenTable([
        /* 0x20 */ '{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"2 examples"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":[',
        /* 0x21 */ '{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"3 examples"},{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":[',
        /* 0x22 */ '{"tag":"details","data":{"content":"details-entry-Grammar"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"Grammar"},{"tag":"div","data":{"content":"Grammar-content"},"content":"',
        /* 0x23 */ '{"tag":"details","data":{"content":"details-entry-examples"},"content":[{"tag":"summary","data":{"content":"summary-entry"},"content":"',
        /* 0x24 */ '{"tag":"details","data":{"content":"details-entry-',
        /* 0x25 */ '{"tag":"summary","data":{"content":"summary-entry"},"content":"',
        /* 0x26 */ '{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[',
        /* 0x27 */ '{"tag":"div","data":{"content":"example-sentence-c"},"lang":"en","content":"',
        /* 0x28 */ '{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":"',
        /* 0x29 */ '{"tag":"div","data":{"content":"preamble"},"content":[',
        /* 0x2a */ '{"tag":"div","content":[{"tag":"div","data":{"content":"tags"},"content":[',
        /* 0x2b */ '{"tag":"div","data":{"content":"related-words"},"lang":"en","content":[',
        /* 0x2c */ '{"tag":"div","data":{"content":"synonyms"},"content":{"tag":"ul","data":{"content":"synonyms-list"},"content":[',
        /* 0x2d */ '{"tag":"div","data":{"content":"antonyms"},"content":{"tag":"ul","data":{"content":"antonyms-list"},"content":[',
        /* 0x2e */ '{"tag":"li","data":{"content":"synonym-item"},"content":"',
        /* 0x2f */ '{"tag":"li","data":{"content":"antonym-item"},"content":"',
        /* 0x30 */ '{"tag":"a","href":"https://en.wiktionary.org/wiki/',
        /* 0x31 */ '{"tag":"ul","content":[',
        /* 0x32 */ '{"tag":"ul","data":{"content":"',
        /* 0x33 */ '{"tag":"a","href":"',
        /* 0x34 */ '{"tag":"li","content":"',
        /* 0x35 */ '{"tag":"span","style":{',
        /* 0x36 */ '{"tag":"span","lang":"',
        /* 0x37 */ '{"tag":"span","content":',
        /* 0x38 */ '},"content":"',
        /* 0x39 */ '},"content":[',
        /* 0x3a */ '},"content":',
        /* 0x3b */ '{"tag":"div","lang":"',
        /* 0x3c */ '{"tag":"div","style":{',
        /* 0x3d */ '{"tag":"div","data":{"class":"',
        /* 0x3e */ '{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/',
        /* 0x3f */ '","data":{"content":"tag","category":"topic"},"content":"',
        /* 0x40 */ '","data":{"content":"tag","category":"partOfSpeech"},"content":"',
        /* 0x41 */ '","data":{"content":"tag","category":"grammar"},"content":"',
        /* 0x42 */ '","data":{"content":"tag","category":"register"},"content":"',
        /* 0x43 */ '","data":{"content":"tag","category":"archaism"},"content":"',
        /* 0x44 */ '","data":{"content":"tag","category":"variety"},"content":"',
        /* 0x45 */ '","data":{"content":"tag","category":"usage"},"content":"',
        /* 0x46 */ '","data":{"content":"tag","category":"morphology"},"content":"',
        /* 0x47 */ '","data":{"content":"tag","category":"',
        /* 0x48 */ '#English","content":"Wiktionary"}," | ",{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/',
        /* 0x49 */ '.html","content":"Kaikki"}]}',
        /* 0x4a */ '"]}]}}]}]}]}]},',
        /* 0x4b */ '"}]}}]}]}]}]},',
        /* 0x4c */ '"]},',
        /* 0x4d */ '"}]}}]}]}]},',
        /* 0x4e */ '"]}]}},',
        /* 0x4f */ '"}]}}]},',
        /* 0x50 */ '"]}]}}]}]},',
        /* 0x51 */ '"}]}},',
        /* 0x52 */ ' (third-person singular simple present ',
        /* 0x53 */ ', present participle ',
        /* 0x54 */ ', simple past and past participle ',
        /* 0x55 */ ' (countable and uncountable, plural ',
        /* 0x56 */ ' (usually uncountable, plural ',
        /* 0x57 */ ' (not comparable)',
        /* 0x58 */ ' (uncountable)',
        /* 0x59 */ ' (plural ',
        /* 0x5a */ ' (comparative ',
        /* 0x5b */ ', superlative ',
        /* 0x5c */ 'From Middle English ',
        /* 0x5d */ 'From Old English ',
        /* 0x5e */ 'from Proto-Indo-European ',
        /* 0x5f */ 'from Proto-Germanic ',
        /* 0x60 */ 'from Latin ',
        /* 0x61 */ 'from Ancient Greek ',
        /* 0x62 */ 'from Old French ',
        /* 0x63 */ 'Etymology tree\\n',
        /* 0x64 */ 'Alternative form of ',
        /* 0x65 */ 'Alternative spelling of ',
        /* 0x66 */ 'A surname from ',
        /* 0x67 */ 'Pertaining to ',
        /* 0x68 */ ' (plural only)',
        /* 0x69 */ ' (comparable)',
        /* 0x6a */ '\\nProto-Indo-European ',
        /* 0x6b */ '\\nEnglish ',
        /* 0x6c */ '\\nAncient Greek ',
        /* 0x6d */ '\\nMiddle English ',
        /* 0x6e */ '\\nProto-Italic ',
        /* 0x6f */ '\\nLatin ',
        /* 0x70 */ '\\nProto-Germanic ',
        /* 0x71 */ '\\nProto-West Germanic ',
        /* 0x72 */ '\\nProto-Hellenic ',
        /* 0x73 */ '\\nOld French ',
        /* 0x74 */ '\\nOld English ',
        /* 0x75 */ '"}]}}]}]},',
        /* 0x76 */ '"}]}]}}]}]}]},',
        /* 0x77 */ '"}]}]}},',
    ]);
    cachedWtyV2Tables = {
        tokenTable,
        extTable,
        backlinkOpenBytes: encoder.encode('{"tag":"div","data":{"content":"backlink"},"content":[{"tag":"a","href":"https://en.wiktionary.org/wiki/'),
        backlinkMidBytes: encoder.encode('#English","content":"Wiktionary"}," | ",{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/'),
        backlinkEndBytes: encoder.encode('.html","content":"Kaikki"}]}]}]'),
    };
    return cachedWtyV2Tables;
}

/**
 * Lazily builds the inflection form (`0x0b` v2) token table so non-WTY workers pay no startup cost.
 * @returns {{bytes: Uint8Array[], lengths: Uint16Array}}
 */
function getInflectionFormTable() {
    if (cachedInflectionFormTable !== null) { return cachedInflectionFormTable; }
    cachedInflectionFormTable = buildGlossaryExtTokenTable([
        /* 0x20 */ '["plural"]',
        /* 0x21 */ '["alternative"]',
        /* 0x22 */ '["alt-of"]',
        /* 0x23 */ '["third-person singular present indicative simple"]',
        /* 0x24 */ '["present gerund participle and"]',
        /* 0x25 */ '["past past participle simple and"]',
        /* 0x26 */ '["uncountable"]',
        /* 0x27 */ '["obsolete"]',
        /* 0x28 */ '["past participle"]',
        /* 0x29 */ '["not-comparable"]',
        /* 0x2a */ '["third-person singular present"]',
        /* 0x2b */ '["present participle"]',
        /* 0x2c */ '["countable"]',
        /* 0x2d */ '["second-person singular present indicative simple"]',
        /* 0x2e */ '["past simple"]',
        /* 0x2f */ '["archaic"]',
        /* 0x30 */ '["superlative"]',
        /* 0x31 */ '["comparative"]',
        /* 0x32 */ '["misspelling"]',
        /* 0x33 */ '["pronunciation-spelling"]',
        /* 0x34 */ '["UK"]',
        /* 0x35 */ '["nonstandard"]',
        /* 0x36 */ '["rare"]',
        /* 0x37 */ '["dated"]',
        /* 0x38 */ '["alternative pronunciation-spelling"]',
        /* 0x39 */ '["plural-only"]',
        /* 0x3a */ '["alternative abbreviation"]',
        /* 0x3b */ '["plural past"]',
        /* 0x3c */ '["first/second/third-person singular past"]',
        /* 0x3d */ '["usually"]',
        /* 0x3e */ '["past subjunctive"]',
        /* 0x3f */ '["past participle UK"]',
        /* 0x40 */ '["past participle US"]',
        /* 0x41 */ '["past"]',
        /* 0x42 */ '["alternative UK"]',
        /* 0x43 */ '["US"]',
        /* 0x44 */ '["morpheme"]',
        /* 0x45 */ '["alternative US"]',
        /* 0x46 */ '["slang"]',
        /* 0x47 */ '["dialectal"]',
        /* 0x48 */ '["present participle US"]',
        /* 0x49 */ '["present participle UK"]',
        /* 0x4a */ '["contraction"]',
        /* 0x4b */ '["Internet"]',
        /* 0x4c */ '["informal"]',
        /* 0x4d */ '["alternative Scotland"]',
        /* 0x4e */ '["uncommon"]',
        /* 0x4f */ '["historical"]',
        /* 0x50 */ '["colloquial"]',
        /* 0x51 */ '["no-plural"]',
        /* 0x52 */ '["alternative uncommon"]',
        /* 0x53 */ '["abbreviation"]',
        /* 0x54 */ '["humorous"]',
        /* 0x55 */ '["alternative Northumbria"]',
        /* 0x56 */ '["singular"]',
        /* 0x57 */ '["standard"]',
        /* 0x58 */ '["alternative misspelling"]',
        /* 0x59 */ '["Ireland"]',
        /* 0x5a */ '["alternative Internet"]',
        /* 0x5b */ '["second-person singular past indicative simple"]',
        /* 0x5c */ '["Scotland"]',
        /* 0x5d */ '["vulgar"]',
        /* 0x5e */ '["deliberate"]',
    ]);
    return cachedInflectionFormTable;
}

export const RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES = 28;

export const RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES = 20;

export const RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES = 4;

export const RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES = 16;

export const RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES = 4096;

export const RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET = 0xfffff;

export const RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE = 0x100000;

export const RAW_TERM_CONTENT_INLINE_BLOCK_MAX_BATCH_BLOCKS = 4095;

export const RAW_TERM_CONTENT_INLINE_BLOCK_MAX_HEADER_SLOT = Math.floor(Number.MAX_SAFE_INTEGER / RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE);

export const RAW_TERM_CONTENT_DICT_NAME = 'raw-v2';

export const RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME = 'raw-v3';

export const RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME = 'raw-v4';

export const RAW_TERM_CONTENT_TOKEN_DICT_NAME = 'raw-v6';

export const RAW_TERM_CONTENT_BLOCK_DICT_NAME_PREFIX = 'raw-block-v1';

export const RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX = 'raw-block-v2';

export const RAW_TERM_CONTENT_PACKED_BLOCK_DICT_NAME_PREFIX = 'raw-block-v3';

export const RAW_TERM_CONTENT_INLINE_BLOCK_DICT_NAME_PREFIX = 'raw-block-v4';

export const RAW_TERM_CONTENT_COLUMNAR_BLOCK_DICT_NAME_PREFIX = 'raw-block-v5';

/**
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isRawTermContentTokenBinary(bytes) {
    return (
        bytes.byteLength >= RAW_TERM_CONTENT_TOKEN_HEADER_BYTES &&
        bytes[0] === RAW_TERM_CONTENT_TOKEN_MAGIC[0] &&
        bytes[1] === RAW_TERM_CONTENT_TOKEN_MAGIC[1] &&
        bytes[2] === RAW_TERM_CONTENT_TOKEN_MAGIC[2] &&
        bytes[3] === RAW_TERM_CONTENT_TOKEN_MAGIC[3]
    );
}

/**
 * @param {string|null} compressionDictName
 * @returns {string}
 */
export function createRawTermContentBlockDictName(compressionDictName) {
    return compressionDictName === null ? RAW_TERM_CONTENT_BLOCK_DICT_NAME_PREFIX : `${RAW_TERM_CONTENT_BLOCK_DICT_NAME_PREFIX}:${compressionDictName}`;
}

/**
 * @param {string} contentDictName
 * @returns {string|null|undefined} Undefined when the name is not a block format.
 */
export function getRawTermContentBlockCompressionDictName(contentDictName) {
    if (contentDictName === RAW_TERM_CONTENT_BLOCK_DICT_NAME_PREFIX) { return null; }
    const prefix = `${RAW_TERM_CONTENT_BLOCK_DICT_NAME_PREFIX}:`;
    if (contentDictName.startsWith(prefix)) { return contentDictName.substring(prefix.length); }
    if (contentDictName === RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX) { return null; }
    const compactPrefix = `${RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX}:`;
    if (contentDictName.startsWith(compactPrefix)) { return contentDictName.substring(compactPrefix.length); }
    if (contentDictName === RAW_TERM_CONTENT_PACKED_BLOCK_DICT_NAME_PREFIX) { return null; }
    const packedPrefix = `${RAW_TERM_CONTENT_PACKED_BLOCK_DICT_NAME_PREFIX}:`;
    if (contentDictName.startsWith(packedPrefix)) { return contentDictName.substring(packedPrefix.length); }
    if (contentDictName === RAW_TERM_CONTENT_INLINE_BLOCK_DICT_NAME_PREFIX) { return null; }
    const inlinePrefix = `${RAW_TERM_CONTENT_INLINE_BLOCK_DICT_NAME_PREFIX}:`;
    if (contentDictName.startsWith(inlinePrefix)) { return contentDictName.substring(inlinePrefix.length); }
    if (contentDictName === RAW_TERM_CONTENT_COLUMNAR_BLOCK_DICT_NAME_PREFIX) { return null; }
    const columnarPrefix = `${RAW_TERM_CONTENT_COLUMNAR_BLOCK_DICT_NAME_PREFIX}:`;
    if (contentDictName.startsWith(columnarPrefix)) { return contentDictName.substring(columnarPrefix.length); }
    return void 0;
}

/**
 * @param {string} contentDictName
 * @returns {boolean}
 */
export function isRawTermContentPackedBlockDictName(contentDictName) {
    return (
        contentDictName === RAW_TERM_CONTENT_PACKED_BLOCK_DICT_NAME_PREFIX ||
        contentDictName.startsWith(`${RAW_TERM_CONTENT_PACKED_BLOCK_DICT_NAME_PREFIX}:`)
    );
}

/**
 * @param {string} contentDictName
 * @returns {boolean}
 */
export function isRawTermContentColumnarBlockDictName(contentDictName) {
    return (
        contentDictName === RAW_TERM_CONTENT_COLUMNAR_BLOCK_DICT_NAME_PREFIX ||
        contentDictName.startsWith(`${RAW_TERM_CONTENT_COLUMNAR_BLOCK_DICT_NAME_PREFIX}:`)
    );
}

/**
 * @param {string} contentDictName
 * @returns {boolean}
 */
export function isRawTermContentInlineBlockDictName(contentDictName) {
    return (
        contentDictName === RAW_TERM_CONTENT_INLINE_BLOCK_DICT_NAME_PREFIX ||
        contentDictName.startsWith(`${RAW_TERM_CONTENT_INLINE_BLOCK_DICT_NAME_PREFIX}:`) ||
        isRawTermContentColumnarBlockDictName(contentDictName)
    );
}

/**
 * Gets the physical reference width for a recognized block content format.
 * Codec suffixes do not affect the reference layout.
 * @param {string} contentDictName
 * @returns {number|undefined} Undefined when the name is not a recognized block format.
 */
export function getRawTermContentBlockReferenceBytes(contentDictName) {
    if (typeof getRawTermContentBlockCompressionDictName(contentDictName) === 'undefined') { return void 0; }
    if (
        contentDictName === RAW_TERM_CONTENT_BLOCK_DICT_NAME_PREFIX ||
        contentDictName.startsWith(`${RAW_TERM_CONTENT_BLOCK_DICT_NAME_PREFIX}:`)
    ) {
        return RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES;
    }
    if (
        contentDictName === RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX ||
        contentDictName.startsWith(`${RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX}:`)
    ) {
        return RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES;
    }
    if (isRawTermContentPackedBlockDictName(contentDictName)) {
        return RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES;
    }
    return void 0;
}

/**
 * @param {string|null} compressionDictName
 * @returns {string}
 */
export function createRawTermContentCompactBlockDictName(compressionDictName) {
    return compressionDictName === null ? RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX : `${RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX}:${compressionDictName}`;
}

/**
 * @param {string|null} compressionDictName
 * @returns {string}
 */
export function createRawTermContentPackedBlockDictName(compressionDictName) {
    return compressionDictName === null ? RAW_TERM_CONTENT_PACKED_BLOCK_DICT_NAME_PREFIX : `${RAW_TERM_CONTENT_PACKED_BLOCK_DICT_NAME_PREFIX}:${compressionDictName}`;
}

/**
 * @param {string|null} compressionDictName
 * @returns {string}
 */
export function createRawTermContentInlineBlockDictName(compressionDictName) {
    return compressionDictName === null ? RAW_TERM_CONTENT_INLINE_BLOCK_DICT_NAME_PREFIX : `${RAW_TERM_CONTENT_INLINE_BLOCK_DICT_NAME_PREFIX}:${compressionDictName}`;
}

/**
 * @param {string|null} compressionDictName
 * @returns {string}
 */
export function createRawTermContentColumnarBlockDictName(compressionDictName) {
    return compressionDictName === null ? RAW_TERM_CONTENT_COLUMNAR_BLOCK_DICT_NAME_PREFIX : `${RAW_TERM_CONTENT_COLUMNAR_BLOCK_DICT_NAME_PREFIX}:${compressionDictName}`;
}

/**
 * Decodes a `raw-block-v4` or `raw-block-v5` inline block content offset into its 16-byte aligned
 * physical header offset and 20-bit in-block entry offset without OPFS I/O.
 * @param {number} contentOffset
 * @returns {{headerOffset: number, entryOffset: number}|null}
 */
export function decodeRawTermContentInlineBlockOffset(contentOffset) {
    if (!Number.isSafeInteger(contentOffset) || contentOffset < 0) { return null; }
    const headerSlot = Math.floor(contentOffset / RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE);
    const entryOffset = contentOffset - (headerSlot * RAW_TERM_CONTENT_INLINE_BLOCK_ENTRY_OFFSET_STRIDE);
    const headerOffset = headerSlot * RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES;
    if (!Number.isSafeInteger(headerOffset) || headerOffset < 0) { return null; }
    return {headerOffset, entryOffset};
}

/**
 * @param {DataView} view
 * @param {number} offset
 * @param {number} blockOffset
 * @param {number} blockCompressedLength
 * @param {number} blockUncompressedLength
 * @throws {RangeError} When a block header field lies outside supported bounds.
 */
export function writeRawTermContentPackedBlockHeader(
    view,
    offset,
    blockOffset,
    blockCompressedLength,
    blockUncompressedLength,
) {
    if (
        !Number.isSafeInteger(blockOffset) || blockOffset < 0 ||
        !Number.isSafeInteger(blockCompressedLength) || blockCompressedLength <= 0 || blockCompressedLength >= U32_RANGE ||
        !Number.isSafeInteger(blockUncompressedLength) || blockUncompressedLength <= 0 || blockUncompressedLength >= U32_RANGE ||
        !Number.isSafeInteger(offset) || offset < 0 || offset + RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES > view.byteLength ||
        !Number.isSafeInteger(blockOffset + blockCompressedLength)
    ) {
        throw new RangeError('Invalid packed term-content block header');
    }
    view.setUint32(offset, blockOffset, true);
    view.setUint32(offset + 4, Math.floor(blockOffset / U32_RANGE), true);
    view.setUint32(offset + 8, blockCompressedLength, true);
    view.setUint32(offset + 12, blockUncompressedLength, true);
}

/**
 * @param {Uint8Array} bytes
 * @param {number} contentOffset
 * @returns {{headerOffset: number, entryOffset: number}|null}
 */
export function decodeRawTermContentPackedBlockReferenceWord(bytes, contentOffset) {
    if (
        bytes.byteLength !== RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES ||
        !Number.isSafeInteger(contentOffset) ||
        contentOffset < RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES
    ) { return null; }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = view.getUint32(0, true);
    const entryIndex = word >>> 20;
    const entryOffset = word & RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET;
    const headerOffset = contentOffset - RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES - (entryIndex * RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES);
    if (!Number.isSafeInteger(headerOffset) || headerOffset < 0) { return null; }
    return {headerOffset, entryOffset};
}

/**
 * @param {Uint8Array} headerBytes
 * @param {number} entryOffset
 * @param {number} entryLength
 * @returns {{blockOffset: number, blockCompressedLength: number, blockUncompressedLength: number, entryOffset: number, entryLength: number}|null}
 */
export function decodeRawTermContentPackedBlockHeader(headerBytes, entryOffset, entryLength) {
    if (
        headerBytes.byteLength !== RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES ||
        !Number.isSafeInteger(entryOffset) || entryOffset < 0 ||
        !Number.isSafeInteger(entryLength) || entryLength <= 0 || entryLength >= U32_RANGE
    ) { return null; }
    const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
    const blockOffset = view.getUint32(0, true) + view.getUint32(4, true) * U32_RANGE;
    const blockCompressedLength = view.getUint32(8, true);
    const blockUncompressedLength = view.getUint32(12, true);
    if (
        !Number.isSafeInteger(blockOffset) ||
        blockCompressedLength <= 0 ||
        blockUncompressedLength <= 0 ||
        !Number.isSafeInteger(blockOffset + blockCompressedLength) ||
        entryOffset + entryLength > blockUncompressedLength
    ) {
        return null;
    }
    return {blockOffset, blockCompressedLength, blockUncompressedLength, entryOffset, entryLength};
}

/**
 * @param {number} blockOffset
 * @param {number} blockCompressedLength
 * @param {number} blockUncompressedLength
 * @param {number} entryOffset
 * @returns {Uint8Array}
 */
export function encodeRawTermContentCompactBlockReference(blockOffset, blockCompressedLength, blockUncompressedLength, entryOffset) {
    const bytes = new Uint8Array(RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES);
    writeRawTermContentCompactBlockReference(
        new DataView(bytes.buffer),
        0,
        blockOffset,
        blockCompressedLength,
        blockUncompressedLength,
        entryOffset,
    );
    return bytes;
}

/**
 * @param {DataView} view
 * @param {number} offset
 * @param {number} blockOffset
 * @param {number} blockCompressedLength
 * @param {number} blockUncompressedLength
 * @param {number} entryOffset
 * @throws {RangeError} When a reference field or its destination lies outside the supported bounds.
 */
export function writeRawTermContentCompactBlockReference(
    view,
    offset,
    blockOffset,
    blockCompressedLength,
    blockUncompressedLength,
    entryOffset,
) {
    if (
        !Number.isSafeInteger(blockOffset) || blockOffset < 0 ||
        !Number.isSafeInteger(blockCompressedLength) || blockCompressedLength <= 0 || blockCompressedLength >= U32_RANGE ||
        !Number.isSafeInteger(blockUncompressedLength) || blockUncompressedLength <= 0 || blockUncompressedLength >= U32_RANGE ||
        !Number.isSafeInteger(entryOffset) || entryOffset < 0 || entryOffset >= blockUncompressedLength ||
        !Number.isSafeInteger(offset) || offset < 0 || offset + RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES > view.byteLength ||
        !Number.isSafeInteger(blockOffset + blockCompressedLength)
    ) {
        throw new RangeError('Invalid compact term-content block reference');
    }
    view.setUint32(offset, blockOffset, true);
    view.setUint32(offset + 4, Math.floor(blockOffset / U32_RANGE), true);
    view.setUint32(offset + 8, blockCompressedLength, true);
    view.setUint32(offset + 12, blockUncompressedLength, true);
    view.setUint32(offset + 16, entryOffset, true);
}

/**
 * @param {Uint8Array} bytes
 * @param {number} entryLength
 * @returns {{blockOffset: number, blockCompressedLength: number, blockUncompressedLength: number, entryOffset: number, entryLength: number}|null}
 */
export function decodeRawTermContentCompactBlockReference(bytes, entryLength) {
    if (
        bytes.byteLength !== RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES ||
        !Number.isSafeInteger(entryLength) || entryLength <= 0 || entryLength >= U32_RANGE
    ) { return null; }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const blockOffset = view.getUint32(0, true) + view.getUint32(4, true) * U32_RANGE;
    const blockCompressedLength = view.getUint32(8, true);
    const blockUncompressedLength = view.getUint32(12, true);
    const entryOffset = view.getUint32(16, true);
    if (
        !Number.isSafeInteger(blockOffset) ||
        blockCompressedLength <= 0 ||
        blockUncompressedLength <= 0 ||
        !Number.isSafeInteger(blockOffset + blockCompressedLength) ||
        entryOffset + entryLength > blockUncompressedLength
    ) {
        return null;
    }
    return {blockOffset, blockCompressedLength, blockUncompressedLength, entryOffset, entryLength};
}

/**
 * @param {number} blockOffset
 * @param {number} blockCompressedLength
 * @param {number} blockUncompressedLength
 * @param {number} entryOffset
 * @param {number} entryLength
 * @returns {Uint8Array}
 */
export function encodeRawTermContentBlockReference(blockOffset, blockCompressedLength, blockUncompressedLength, entryOffset, entryLength) {
    const bytes = new Uint8Array(RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES);
    writeRawTermContentBlockReference(
        new DataView(bytes.buffer),
        0,
        blockOffset,
        blockCompressedLength,
        blockUncompressedLength,
        entryOffset,
        entryLength,
    );
    return bytes;
}

/**
 * Writes a reference into an existing slab without allocating a per-reference view.
 * Validates the complete reference before the first write to avoid narrowing
 * invalid numbers or leaving a partially written reference in the slab.
 * @param {DataView} view
 * @param {number} offset
 * @param {number} blockOffset
 * @param {number} blockCompressedLength
 * @param {number} blockUncompressedLength
 * @param {number} entryOffset
 * @param {number} entryLength
 * @throws {RangeError} When a reference field or its destination lies outside the supported bounds.
 */
export function writeRawTermContentBlockReference(
    view,
    offset,
    blockOffset,
    blockCompressedLength,
    blockUncompressedLength,
    entryOffset,
    entryLength,
) {
    if (
        !Number.isSafeInteger(blockOffset) || blockOffset < 0 ||
        !Number.isSafeInteger(blockCompressedLength) || blockCompressedLength <= 0 || blockCompressedLength >= U32_RANGE ||
        !Number.isSafeInteger(blockUncompressedLength) || blockUncompressedLength <= 0 || blockUncompressedLength >= U32_RANGE ||
        !Number.isSafeInteger(entryOffset) || entryOffset < 0 || entryOffset >= blockUncompressedLength ||
        !Number.isSafeInteger(entryLength) || entryLength <= 0 || entryLength > blockUncompressedLength - entryOffset ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > view.byteLength - RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES ||
        !Number.isSafeInteger(blockOffset + blockCompressedLength)
    ) {
        throw new RangeError('Invalid term-content block reference');
    }
    view.setUint32(offset, RAW_TERM_CONTENT_BLOCK_REFERENCE_MAGIC_U32, true);
    view.setUint32(offset + 4, blockOffset, true);
    view.setUint32(offset + 8, Math.floor(blockOffset / U32_RANGE), true);
    view.setUint32(offset + 12, blockCompressedLength, true);
    view.setUint32(offset + 16, blockUncompressedLength, true);
    view.setUint32(offset + 20, entryOffset, true);
    view.setUint32(offset + 24, entryLength, true);
}

/**
 * @param {Uint8Array} bytes
 * @returns {{blockOffset: number, blockCompressedLength: number, blockUncompressedLength: number, entryOffset: number, entryLength: number}|null}
 */
export function decodeRawTermContentBlockReference(bytes) {
    if (
        bytes.byteLength !== RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES ||
        bytes[0] !== RAW_TERM_CONTENT_BLOCK_REFERENCE_MAGIC[0] ||
        bytes[1] !== RAW_TERM_CONTENT_BLOCK_REFERENCE_MAGIC[1] ||
        bytes[2] !== RAW_TERM_CONTENT_BLOCK_REFERENCE_MAGIC[2] ||
        bytes[3] !== RAW_TERM_CONTENT_BLOCK_REFERENCE_MAGIC[3]
    ) {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const blockOffset = view.getUint32(4, true) + view.getUint32(8, true) * U32_RANGE;
    const blockCompressedLength = view.getUint32(12, true);
    const blockUncompressedLength = view.getUint32(16, true);
    const entryOffset = view.getUint32(20, true);
    const entryLength = view.getUint32(24, true);
    if (
        !Number.isSafeInteger(blockOffset) ||
        blockCompressedLength <= 0 ||
        blockUncompressedLength <= 0 ||
        entryLength <= 0 ||
        !Number.isSafeInteger(blockOffset + blockCompressedLength) ||
        entryOffset + entryLength > blockUncompressedLength
    ) {
        return null;
    }
    return {blockOffset, blockCompressedLength, blockUncompressedLength, entryOffset, entryLength};
}

/**
 * @param {Uint8Array} bytes
 * @param {TextDecoder} textDecoder
 * @returns {{rules: string, definitionTags: string, termTags: string, glossaryJsonOffset: number, glossaryJsonLength: number}|null}
 */
export function decodeRawTermContentHeader(bytes, textDecoder) {
    if (!isRawTermContentBinary(bytes)) {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rulesLength = view.getUint32(4, true);
    const definitionTagsLength = view.getUint32(8, true);
    const termTagsLength = view.getUint32(12, true);
    const glossaryJsonLength = view.getUint32(16, true);
    const totalLength = RAW_TERM_CONTENT_HEADER_BYTES + rulesLength + definitionTagsLength + termTagsLength + glossaryJsonLength;
    if (totalLength !== bytes.byteLength) {
        return null;
    }
    let offset = RAW_TERM_CONTENT_HEADER_BYTES;
    const rules = decodeRawTermString(bytes, offset, rulesLength, textDecoder);
    offset += rulesLength;
    const definitionTags = decodeRawTermString(bytes, offset, definitionTagsLength, textDecoder);
    offset += definitionTagsLength;
    const termTags = decodeRawTermString(bytes, offset, termTagsLength, textDecoder);
    offset += termTagsLength;
    return {rules, definitionTags, termTags, glossaryJsonOffset: offset, glossaryJsonLength};
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @returns {Uint8Array}
 */
export function getRawTermContentGlossaryJsonBytes(bytes, offset, length) {
    return bytes.subarray(offset, offset + length);
}

/**
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isRawTermContentBinary(bytes) {
    return (
        bytes.byteLength >= RAW_TERM_CONTENT_HEADER_BYTES &&
        bytes[0] === RAW_TERM_CONTENT_MAGIC[0] &&
        bytes[1] === RAW_TERM_CONTENT_MAGIC[1] &&
        bytes[2] === RAW_TERM_CONTENT_MAGIC[2] &&
        bytes[3] === RAW_TERM_CONTENT_MAGIC[3]
    );
}

/**
 * Validates the complete length-delimited ordinary raw-content header without
 * decoding its strings or glossary JSON.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isValidRawTermContentBinary(bytes) {
    if (!isRawTermContentBinary(bytes)) {
        return false;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rulesLength = view.getUint32(4, true);
    const definitionTagsLength = view.getUint32(8, true);
    const termTagsLength = view.getUint32(12, true);
    const glossaryJsonLength = view.getUint32(16, true);
    return (
        RAW_TERM_CONTENT_HEADER_BYTES +
        rulesLength +
        definitionTagsLength +
        termTagsLength +
        glossaryJsonLength
    ) === bytes.byteLength;
}

/**
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isRawTermContentSharedGlossaryBinary(bytes) {
    return (
        bytes.byteLength >= RAW_TERM_CONTENT_SHARED_GLOSSARY_HEADER_BYTES &&
        bytes[0] === RAW_TERM_CONTENT_SHARED_GLOSSARY_MAGIC[0] &&
        bytes[1] === RAW_TERM_CONTENT_SHARED_GLOSSARY_MAGIC[1] &&
        bytes[2] === RAW_TERM_CONTENT_SHARED_GLOSSARY_MAGIC[2] &&
        bytes[3] === RAW_TERM_CONTENT_SHARED_GLOSSARY_MAGIC[3]
    );
}

/**
 * @param {Uint8Array} bytes
 * @returns {{rulesLength: number, definitionTagsLength: number, termTagsLength: number, glossaryOffset: number, glossaryLength: number}|null}
 */
function getRawTermContentSharedGlossaryFields(bytes) {
    if (!isRawTermContentSharedGlossaryBinary(bytes)) {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rulesLength = view.getUint32(4, true);
    const definitionTagsLength = view.getUint32(8, true);
    const termTagsLength = view.getUint32(12, true);
    const glossaryOffset = Number(view.getBigUint64(16, true));
    const glossaryLength = view.getUint32(24, true);
    const totalLength = RAW_TERM_CONTENT_SHARED_GLOSSARY_HEADER_BYTES + rulesLength + definitionTagsLength + termTagsLength;
    if (totalLength !== bytes.byteLength || !isValidSharedGlossaryRange(glossaryOffset, glossaryLength)) {
        return null;
    }
    return {rulesLength, definitionTagsLength, termTagsLength, glossaryOffset, glossaryLength};
}

/**
 * Validates the complete length-delimited shared-glossary header without
 * decoding its tag strings.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isValidRawTermContentSharedGlossaryBinary(bytes) {
    return getRawTermContentSharedGlossaryFields(bytes) !== null;
}

/**
 * @param {string} rules
 * @param {string} definitionTags
 * @param {string} termTags
 * @param {Uint8Array} glossaryJsonBytes
 * @param {TextEncoder} textEncoder
 * @returns {Uint8Array}
 */
export function encodeRawTermContentBinary(rules, definitionTags, termTags, glossaryJsonBytes, textEncoder) {
    const rulesBytes = textEncoder.encode(rules);
    const definitionTagsBytes = textEncoder.encode(definitionTags);
    const termTagsBytes = textEncoder.encode(termTags);
    const totalBytes = (
        RAW_TERM_CONTENT_HEADER_BYTES +
        rulesBytes.byteLength +
        definitionTagsBytes.byteLength +
        termTagsBytes.byteLength +
        glossaryJsonBytes.byteLength
    );
    const bytes = new Uint8Array(totalBytes);
    bytes.set(RAW_TERM_CONTENT_MAGIC, 0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint32(4, rulesBytes.byteLength, true);
    view.setUint32(8, definitionTagsBytes.byteLength, true);
    view.setUint32(12, termTagsBytes.byteLength, true);
    view.setUint32(16, glossaryJsonBytes.byteLength, true);
    let offset = RAW_TERM_CONTENT_HEADER_BYTES;
    bytes.set(rulesBytes, offset);
    offset += rulesBytes.byteLength;
    bytes.set(definitionTagsBytes, offset);
    offset += definitionTagsBytes.byteLength;
    bytes.set(termTagsBytes, offset);
    offset += termTagsBytes.byteLength;
    bytes.set(glossaryJsonBytes, offset);
    return bytes;
}

/**
 * @param {string} rules
 * @param {string} definitionTags
 * @param {string} termTags
 * @param {number} glossaryOffset
 * @param {number} glossaryLength
 * @param {TextEncoder} textEncoder
 * @returns {Uint8Array}
 * @throws {RangeError} When the glossary range cannot be represented exactly.
 */
export function encodeRawTermContentSharedGlossaryBinary(rules, definitionTags, termTags, glossaryOffset, glossaryLength, textEncoder) {
    if (!isValidSharedGlossaryRange(glossaryOffset, glossaryLength)) {
        throw new RangeError('Invalid shared term-content glossary range');
    }
    const rulesBytes = textEncoder.encode(rules);
    const definitionTagsBytes = textEncoder.encode(definitionTags);
    const termTagsBytes = textEncoder.encode(termTags);
    const totalBytes = (
        RAW_TERM_CONTENT_SHARED_GLOSSARY_HEADER_BYTES +
        rulesBytes.byteLength +
        definitionTagsBytes.byteLength +
        termTagsBytes.byteLength
    );
    const bytes = new Uint8Array(totalBytes);
    bytes.set(RAW_TERM_CONTENT_SHARED_GLOSSARY_MAGIC, 0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint32(4, rulesBytes.byteLength, true);
    view.setUint32(8, definitionTagsBytes.byteLength, true);
    view.setUint32(12, termTagsBytes.byteLength, true);
    view.setBigUint64(16, BigInt(glossaryOffset), true);
    view.setUint32(24, glossaryLength, true);
    let offset = RAW_TERM_CONTENT_SHARED_GLOSSARY_HEADER_BYTES;
    bytes.set(rulesBytes, offset);
    offset += rulesBytes.byteLength;
    bytes.set(definitionTagsBytes, offset);
    offset += definitionTagsBytes.byteLength;
    bytes.set(termTagsBytes, offset);
    return bytes;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} baseOffset
 * @returns {Uint8Array}
 * @throws {RangeError} When a nonzero rebase uses an invalid original or resulting range.
 */
export function rebaseRawTermContentSharedGlossaryBinary(bytes, baseOffset) {
    if (!isRawTermContentSharedGlossaryBinary(bytes) || baseOffset === 0) {
        return bytes;
    }
    const fields = getRawTermContentSharedGlossaryFields(bytes);
    if (fields === null) {
        throw new RangeError('Invalid shared term-content glossary reference');
    }
    const {glossaryOffset, glossaryLength} = fields;
    const rebasedOffset = glossaryOffset + baseOffset;
    if (
        !Number.isSafeInteger(baseOffset) ||
        !isValidSharedGlossaryRange(rebasedOffset, glossaryLength)
    ) {
        throw new RangeError('Invalid rebased shared term-content glossary range');
    }
    const rebasedBytes = Uint8Array.from(bytes);
    const rebasedView = new DataView(rebasedBytes.buffer, rebasedBytes.byteOffset, rebasedBytes.byteLength);
    rebasedView.setBigUint64(16, BigInt(rebasedOffset), true);
    return rebasedBytes;
}

/**
 * @param {Uint8Array} bytes
 * @param {TextDecoder} textDecoder
 * @returns {{rules: string, definitionTags: string, termTags: string, glossaryOffset: number, glossaryLength: number}|null}
 */
export function decodeRawTermContentSharedGlossaryHeader(bytes, textDecoder) {
    const fields = getRawTermContentSharedGlossaryFields(bytes);
    if (fields === null) {
        return null;
    }
    const {rulesLength, definitionTagsLength, termTagsLength, glossaryOffset, glossaryLength} = fields;
    let offset = RAW_TERM_CONTENT_SHARED_GLOSSARY_HEADER_BYTES;
    const rules = decodeRawTermString(bytes, offset, rulesLength, textDecoder);
    offset += rulesLength;
    const definitionTags = decodeRawTermString(bytes, offset, definitionTagsLength, textDecoder);
    offset += definitionTagsLength;
    const termTags = decodeRawTermString(bytes, offset, termTagsLength, textDecoder);
    return {rules, definitionTags, termTags, glossaryOffset, glossaryLength};
}

/**
 * @param {Uint8Array} bytes
 * @param {TextDecoder} textDecoder
 * @returns {{rules: string, definitionTags: string, termTags: string, glossaryJson: string}|null}
 */
export function decodeRawTermContentBinary(bytes, textDecoder) {
    const header = decodeRawTermContentHeader(bytes, textDecoder);
    if (header === null) {
        return null;
    }
    const glossaryJson = decodeRawTermBytes(getRawTermContentGlossaryJsonBytes(bytes, header.glossaryJsonOffset, header.glossaryJsonLength), textDecoder);
    return {rules: header.rules, definitionTags: header.definitionTags, termTags: header.termTags, glossaryJson};
}

/**
 * @param {Uint8Array} bytes
 * @param {TextDecoder} textDecoder
 * @returns {{rules: string, definitionTags: string, termTags: string, glossaryJsonOffset: number, glossaryJsonLength: number}|null}
 */
export function decodeRawTermContentTokenHeader(bytes, textDecoder) {
    if (!isRawTermContentTokenBinary(bytes)) {
        return null;
    }
    let offset = RAW_TERM_CONTENT_TOKEN_HEADER_BYTES;
    const decodeToken = () => {
        const end = bytes.indexOf(0, offset);
        if (end < 0) { return null; }
        const start = offset;
        offset = end + 1;
        if (end - start >= 2 && bytes[start] === 0x22 && bytes[end - 1] === 0x22) {
            if (end - start === 2) { return ''; }
            if (isSimpleJsonStringContent(bytes, start + 1, end - 1)) {
                return decodeRawTermBytes(bytes.subarray(start + 1, end - 1), textDecoder);
            }
        }
        const token = decodeRawTermBytes(bytes.subarray(start, end), textDecoder);
        try {
            const value = /** @type {unknown} */ (parseJson(token));
            return typeof value === 'string' ? value : null;
        } catch {
            return null;
        }
    };
    const rules = decodeToken();
    const definitionTags = decodeToken();
    const termTags = decodeToken();
    if (rules === null || definitionTags === null || termTags === null) {
        return null;
    }
    const glossaryJsonOffset = offset;
    const glossaryJsonLength = bytes.byteLength - glossaryJsonOffset;
    if (glossaryJsonLength <= 0) { return null; }
    return {rules, definitionTags, termTags, glossaryJsonOffset, glossaryJsonLength};
}

const MAX_REUSABLE_TOKEN_GLOSSARY_SCRATCH_BYTES = 512 * 1024;
/** @type {Uint8Array|null} */
let tokenGlossaryDecodeScratch = null;

/**
 * Acquires a scratch byte buffer for token glossary expansion, reusing the
 * module buffer up to `MAX_REUSABLE_TOKEN_GLOSSARY_SCRATCH_BYTES`.
 * @param {number} expandedLength
 * @returns {Uint8Array}
 */
function acquireTokenGlossaryScratch(expandedLength) {
    if (expandedLength <= MAX_REUSABLE_TOKEN_GLOSSARY_SCRATCH_BYTES) {
        if (tokenGlossaryDecodeScratch === null || tokenGlossaryDecodeScratch.byteLength < expandedLength) {
            let cap = tokenGlossaryDecodeScratch === null ? 8192 : tokenGlossaryDecodeScratch.byteLength;
            while (cap < expandedLength) { cap *= 2; }
            tokenGlossaryDecodeScratch = new Uint8Array(Math.min(MAX_REUSABLE_TOKEN_GLOSSARY_SCRATCH_BYTES, cap));
        }
        return tokenGlossaryDecodeScratch.subarray(0, expandedLength);
    }
    return new Uint8Array(expandedLength);
}

/**
 * Checks whether a slice contains pure printable ASCII safe for WTY dynamic
 * `<word>` / `<slug>` expansion (no control chars, quotes, or backslashes).
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isWtyDynamicAsciiSlice(bytes, start, end) {
    if (end <= start) { return false; }
    for (let i = start; i < end; ++i) {
        const b = bytes[i];
        if (b < 0x20 || b > 0x7e || b === 0x22 || b === 0x5c) { return false; }
    }
    return true;
}

/**
 * Counts extra bytes emitted when encoding spaces as `%20` for Wiktionary URLs.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {number}
 */
function countSpaces(bytes, start, end) {
    let spaces = 0;
    for (let i = start; i < end; ++i) {
        if (bytes[i] === 0x20) { ++spaces; }
    }
    return spaces;
}

/**
 * Counts `%20` sequences in an encoded Wiktionary URL slug.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {number}
 */
function countPct20(bytes, start, end) {
    let hits = 0;
    for (let i = start; i + 2 < end; ++i) {
        if (bytes[i] === 0x25 && bytes[i + 1] === 0x32 && bytes[i + 2] === 0x30) {
            ++hits;
            i += 2;
        }
    }
    return hits;
}

/**
 * Returns true when a tokenized glossary payload depends on the row's
 * headword expression (`0x0c` relative inflection or `0x0e` relative WTY v2).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @returns {boolean}
 */
export function isExpressionDependentTokenGlossary(bytes, offset, length) {
    if (length <= 0 || offset < 0 || offset + length > bytes.byteLength) { return false; }
    const marker = bytes[offset];
    return (
        marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_INFLECTION_RELATIVE_MARKER ||
        marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_WTY_V2_RELATIVE_MARKER
    );
}

/**
 * Decodes WTY v2 (`0x08`) or headword-relative WTY v2 (`0x0e`) structured-content
 * token streams with single-byte closing runs, Grammar/Etymology templates,
 * word/stem echoes, and derived Wiktionary/Kaikki backlinks.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @param {TextDecoder} textDecoder
 * @param {string} [expression='']
 * @param {boolean} [isRelative=false]
 * @returns {string|null}
 */
function decodeWtyV2TokenGlossaryJson(bytes, offset, length, textDecoder, expression = '', isRelative = false) {
    if (length < 2) { return null; }
    const start = offset + 1;
    const end = offset + length;
    const {
        tokenTable: {bytes: tokenBytes, lengths: tokenLengths},
        extTable: {bytes: extBytes, lengths: extLengths},
        backlinkOpenBytes: WTY_V2_BACKLINK_OPEN_BYTES,
        backlinkMidBytes: WTY_V2_BACKLINK_MID_BYTES,
        backlinkEndBytes: WTY_V2_BACKLINK_END_BYTES,
    } = getWtyV2Tables();

    /** @type {Uint8Array} */
    let wordSource = bytes;
    let wordStart = -1;
    let wordEnd = -1;
    let wordSpaces = 0;
    let wordAsciiSafe = false;
    if (isRelative) {
        if (typeof expression !== 'string' || expression.length === 0) { return null; }
        const exprBytes = getSharedTextEncoder().encode(expression);
        if (
            exprBytes.byteLength < 2 ||
            exprBytes.byteLength > 128 ||
            !isWtyDynamicAsciiSlice(exprBytes, 0, exprBytes.byteLength)
        ) {
            return null;
        }
        wordSource = exprBytes;
        wordStart = 0;
        wordEnd = exprBytes.byteLength;
        wordAsciiSafe = true;
        wordSpaces = countSpaces(exprBytes, 0, wordEnd);
    } else if (bytes[start] === WTY_V2_TOK_GRAMMAR_ROOT) {
        wordStart = start + 1;
        let p = wordStart;
        while (p < end) {
            const b = bytes[p];
            if (b < 0x20 || b === 0x22) { break; }
            if (b === 0x20 && p + 1 < end && bytes[p + 1] === 0x28) { break; }
            ++p;
        }
        if (p > wordStart) {
            wordEnd = p;
            wordAsciiSafe = isWtyDynamicAsciiSlice(bytes, wordStart, wordEnd);
            if (wordAsciiSafe) {
                wordSpaces = countSpaces(bytes, wordStart, wordEnd);
            }
        }
    }
    const minWordEchoLen = isRelative ? 2 : 4;

    let slugStart = -1;
    let expandedLength = 0;
    for (let i = start; i < end; ++i) {
        const b = bytes[i];
        if (b < 0x20) {
            switch (b) {
                case 0x09:
                case 0x0a:
                case 0x0d: {
                    ++expandedLength;
                    break;
                }
                case RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_ESCAPE: {
                    if (i + 1 >= end) { return null; }
                    const extIdx = bytes[++i] - RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_BASE;
                    if (extIdx < 0 || extIdx >= extLengths.length) { return null; }
                    const extLen = extLengths[extIdx];
                    if (extLen === 0) { return null; }
                    expandedLength += extLen;
                    break;
                }
                case WTY_V2_TOK_BACKLINK_AUTO: {
                    if (!wordAsciiSafe || wordEnd <= wordStart) { return null; }
                    const wordLen = wordEnd - wordStart;
                    const dirPrefixLen = wordLen >= 2 ? 5 : 4;
                    expandedLength += (
                        WTY_V2_BACKLINK_OPEN_BYTES.byteLength +
                        wordLen + wordSpaces * 2 +
                        WTY_V2_BACKLINK_MID_BYTES.byteLength +
                        dirPrefixLen + wordLen +
                        WTY_V2_BACKLINK_END_BYTES.byteLength
                    );
                    break;
                }
                case WTY_V2_TOK_BACKLINK_SLUG_TAIL: {
                    if (slugStart < 0 || i <= slugStart) { return null; }
                    const firstByte = bytes[slugStart];
                    if (firstByte >= 0x80) { return null; }
                    const rawSlugLen = i - slugStart;
                    const unencLen = rawSlugLen - countPct20(bytes, slugStart, i) * 2;
                    if (unencLen <= 0) { return null; }
                    if (unencLen >= 2) {
                        const secondIdx = (firstByte === 0x25 && slugStart + 2 < i && bytes[slugStart + 1] === 0x32 && bytes[slugStart + 2] === 0x30) ?
                            slugStart + 3 :
                            slugStart + 1;
                        if (secondIdx >= i || bytes[secondIdx] >= 0x80) { return null; }
                    }
                    const dirPrefixLen = unencLen >= 2 ? 5 : 4;
                    expandedLength += (
                        WTY_V2_BACKLINK_MID_BYTES.byteLength +
                        dirPrefixLen + unencLen +
                        WTY_V2_BACKLINK_END_BYTES.byteLength
                    );
                    break;
                }
                case WTY_V2_TOK_WORD_ECHO: {
                    if (!wordAsciiSafe || wordEnd - wordStart < minWordEchoLen) { return null; }
                    expandedLength += wordEnd - wordStart;
                    break;
                }
                case WTY_V2_TOK_STEM_ECHO: {
                    if (!wordAsciiSafe || wordEnd - wordStart < 5) { return null; }
                    expandedLength += wordEnd - wordStart - 1;
                    break;
                }
                default: {
                    const tokenLen = tokenLengths[b];
                    if (tokenLen === 0) { return null; }
                    if (b === WTY_V2_TOK_BACKLINK_PREFIX) {
                        slugStart = i + 1;
                    }
                    expandedLength += tokenLen;
                    break;
                }
            }
        } else {
            ++expandedLength;
        }
    }

    const expanded = acquireTokenGlossaryScratch(expandedLength);
    let outPos = 0;
    let runStart = start;
    slugStart = -1;
    for (let i = start; i < end; ++i) {
        const b = bytes[i];
        if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
            if (i > runStart) {
                const runLen = i - runStart;
                if (runLen <= 32) {
                    for (let k = runStart; k < i; ++k) {
                        expanded[outPos++] = bytes[k];
                    }
                } else {
                    expanded.set(bytes.subarray(runStart, i), outPos);
                    outPos += runLen;
                }
            }
            switch (b) {
                case RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_ESCAPE: {
                    const extIdx = bytes[++i] - RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_BASE;
                    const token = extBytes[extIdx];
                    expanded.set(token, outPos);
                    outPos += token.byteLength;
                    runStart = i + 1;
                    break;
                }
                case WTY_V2_TOK_BACKLINK_AUTO: {
                    expanded.set(WTY_V2_BACKLINK_OPEN_BYTES, outPos);
                    outPos += WTY_V2_BACKLINK_OPEN_BYTES.byteLength;
                    for (let k = wordStart; k < wordEnd; ++k) {
                        const ch = wordSource[k];
                        if (ch === 0x20) {
                            expanded[outPos++] = 0x25;
                            expanded[outPos++] = 0x32;
                            expanded[outPos++] = 0x30;
                        } else {
                            expanded[outPos++] = ch;
                        }
                    }
                    expanded.set(WTY_V2_BACKLINK_MID_BYTES, outPos);
                    outPos += WTY_V2_BACKLINK_MID_BYTES.byteLength;
                    const c0 = wordSource[wordStart];
                    const wordLen = wordEnd - wordStart;
                    expanded[outPos++] = c0;
                    expanded[outPos++] = 0x2f;
                    expanded[outPos++] = c0;
                    if (wordLen >= 2) {
                        expanded[outPos++] = wordSource[wordStart + 1];
                    }
                    expanded[outPos++] = 0x2f;
                    for (let k = wordStart; k < wordEnd; ++k) {
                        expanded[outPos++] = wordSource[k];
                    }
                    expanded.set(WTY_V2_BACKLINK_END_BYTES, outPos);
                    outPos += WTY_V2_BACKLINK_END_BYTES.byteLength;
                    runStart = i + 1;
                    break;
                }
                case WTY_V2_TOK_BACKLINK_SLUG_TAIL: {
                    expanded.set(WTY_V2_BACKLINK_MID_BYTES, outPos);
                    outPos += WTY_V2_BACKLINK_MID_BYTES.byteLength;
                    const rawSlugLen = i - slugStart;
                    const unencLen = rawSlugLen - countPct20(bytes, slugStart, i) * 2;
                    const dirPrefixLen = unencLen >= 2 ? 5 : 4;
                    const unencStart = outPos + dirPrefixLen;
                    let uLen = 0;
                    for (let k = slugStart; k < i; ++k) {
                        if (bytes[k] === 0x25 && k + 2 < i && bytes[k + 1] === 0x32 && bytes[k + 2] === 0x30) {
                            expanded[unencStart + uLen++] = 0x20;
                            k += 2;
                        } else {
                            expanded[unencStart + uLen++] = bytes[k];
                        }
                    }
                    const c0 = expanded[unencStart];
                    expanded[outPos] = c0;
                    expanded[outPos + 1] = 0x2f;
                    expanded[outPos + 2] = c0;
                    if (uLen >= 2) {
                        expanded[outPos + 3] = expanded[unencStart + 1];
                        expanded[outPos + 4] = 0x2f;
                    } else {
                        expanded[outPos + 3] = 0x2f;
                    }
                    outPos += dirPrefixLen + uLen;
                    expanded.set(WTY_V2_BACKLINK_END_BYTES, outPos);
                    outPos += WTY_V2_BACKLINK_END_BYTES.byteLength;
                    runStart = i + 1;
                    break;
                }
                case WTY_V2_TOK_WORD_ECHO: {
                    for (let k = wordStart; k < wordEnd; ++k) {
                        expanded[outPos++] = wordSource[k];
                    }
                    runStart = i + 1;
                    break;
                }
                case WTY_V2_TOK_STEM_ECHO: {
                    for (let k = wordStart; k < wordEnd - 1; ++k) {
                        expanded[outPos++] = wordSource[k];
                    }
                    runStart = i + 1;
                    break;
                }
                default: {
                    if (b === WTY_V2_TOK_BACKLINK_PREFIX) {
                        slugStart = i + 1;
                    }
                    const token = /** @type {Uint8Array} */ (tokenBytes[b]);
                    expanded.set(token, outPos);
                    outPos += token.byteLength;
                    runStart = i + 1;
                    break;
                }
            }
        }
    }
    if (end > runStart) {
        const runLen = end - runStart;
        if (runLen <= 32) {
            for (let k = runStart; k < end; ++k) {
                expanded[outPos++] = bytes[k];
            }
        } else {
            expanded.set(bytes.subarray(runStart, end), outPos);
        }
    }
    return textDecoder.decode(expanded);
}

/**
 * Decodes compact non-lemma inflection token streams (`0x0b` v2 or `0x0c`
 * headword-relative v2).
 * Format: `[0x0b|0x0c]` + one or more pairs:
 *   - First pair or after `0x01`: `[formCode][lemma]` (or `[0x7f][lemma][0x03][form]`)
 *     In `0x0c`, if the first byte of `[lemma]` is `0x80..0x9f`, it encodes
 *     `trim = byte & 0x1f` bytes removed from UTF-8 `expression`, followed by
 *     literal suffix bytes.
 *   - After `0x02` (repeat previous lemma): `[formCode]` (or `[0x7f][form]`)
 * where `formCode` is in `0x20..0x5e` (table form) or `0x7f` (literal single-string form).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @param {TextDecoder} textDecoder
 * @param {string} [expression='']
 * @param {boolean} [isRelative=false]
 * @returns {string|null}
 */
function decodeInflectionTokenGlossaryJson(bytes, offset, length, textDecoder, expression = '', isRelative = false) {
    if (length < 3) { return null; }
    /** @type {Uint8Array|null} */
    let exprBytes = null;
    if (isRelative) {
        if (typeof expression !== 'string' || expression.length === 0) { return null; }
        exprBytes = getSharedTextEncoder().encode(expression);
        if (exprBytes.byteLength === 0) { return null; }
    }
    const start = offset + 1;
    const end = offset + length;
    const {bytes: formBytes, lengths: formLengths} = getInflectionFormTable();
    let expandedLength = 2; // outer '[' and ']'
    let p = start;
    let pairCount = 0;
    let prevLemmaLen = -1;
    while (p < end) {
        let isRepeat = false;
        if (pairCount > 0) {
            const sep = bytes[p++];
            if (sep === 0x02) {
                isRepeat = true;
            } else if (sep !== 0x01) {
                return null;
            }
            ++expandedLength; // ','
        }
        if (p >= end) { return null; }
        const formCode = bytes[p++];
        const isLiteralForm = formCode === 0x7f;
        let formIdx = -1;
        if (!isLiteralForm) {
            formIdx = formCode - RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_BASE;
            if (formIdx < 0 || formIdx >= formLengths.length) { return null; }
        }
        let lemmaLen = 0;
        if (isRepeat) {
            if (prevLemmaLen <= 0) { return null; }
            lemmaLen = prevLemmaLen;
        } else if (isRelative && p < end && bytes[p] >= 0x80 && bytes[p] <= 0x9f) {
            const trim = bytes[p++] & 0x1f;
            const exprLen = /** @type {Uint8Array} */ (exprBytes).byteLength;
            if (trim > exprLen) { return null; }
            const prefixLen = exprLen - trim;
            const suffixStart = p;
            while (p < end && bytes[p] !== 0x01 && bytes[p] !== 0x02 && (!isLiteralForm || bytes[p] !== 0x03)) {
                if (bytes[p] < 0x20) { return null; }
                ++p;
            }
            const suffixLen = p - suffixStart;
            lemmaLen = prefixLen + suffixLen;
            if (lemmaLen <= 0) { return null; }
            prevLemmaLen = lemmaLen;
        } else {
            const lemmaStart = p;
            while (p < end && bytes[p] !== 0x01 && bytes[p] !== 0x02 && (!isLiteralForm || bytes[p] !== 0x03)) {
                if (bytes[p] < 0x20) { return null; }
                ++p;
            }
            lemmaLen = p - lemmaStart;
            if (lemmaLen <= 0) { return null; }
            prevLemmaLen = lemmaLen;
        }
        if (isLiteralForm) {
            if (!isRepeat) {
                if (p >= end || bytes[p] !== 0x03) { return null; }
                ++p;
            }
            const formStart = p;
            while (p < end && bytes[p] !== 0x01 && bytes[p] !== 0x02) {
                if (bytes[p] < 0x20) { return null; }
                ++p;
            }
            const formLen = p - formStart;
            if (formLen <= 0) { return null; }
            expandedLength += 9 + lemmaLen + formLen; // '["' + lemma + '",["' + form + '"]]'
        } else {
            expandedLength += 5 + lemmaLen + formLengths[formIdx]; // '["' + lemma + '",' + form + ']'
        }
        ++pairCount;
    }
    if (pairCount === 0) { return null; }
    const expanded = acquireTokenGlossaryScratch(expandedLength);
    let outPos = 0;
    expanded[outPos++] = 0x5b; // '['
    p = start;
    let prevIsDelta = false;
    let prevPrefixLen = 0;
    let prevLemmaStart = -1;
    let prevLemmaEnd = -1;
    for (let k = 0; k < pairCount; ++k) {
        let isRepeat = false;
        if (k > 0) {
            isRepeat = bytes[p++] === 0x02;
            expanded[outPos++] = 0x2c; // ','
        }
        const formCode = bytes[p++];
        const isLiteralForm = formCode === 0x7f;
        expanded[outPos++] = 0x5b; // '['
        expanded[outPos++] = 0x22; // '"'
        if (isRepeat) {
            if (prevIsDelta) {
                const expr = /** @type {Uint8Array} */ (exprBytes);
                for (let q = 0; q < prevPrefixLen; ++q) {
                    expanded[outPos++] = expr[q];
                }
            }
            for (let q = prevLemmaStart; q < prevLemmaEnd; ++q) {
                expanded[outPos++] = bytes[q];
            }
        } else if (isRelative && p < end && bytes[p] >= 0x80 && bytes[p] <= 0x9f) {
            const trim = bytes[p++] & 0x1f;
            const expr = /** @type {Uint8Array} */ (exprBytes);
            const prefixLen = expr.byteLength - trim;
            for (let q = 0; q < prefixLen; ++q) {
                expanded[outPos++] = expr[q];
            }
            prevIsDelta = true;
            prevPrefixLen = prefixLen;
            prevLemmaStart = p;
            while (p < end && bytes[p] !== 0x01 && bytes[p] !== 0x02 && (!isLiteralForm || bytes[p] !== 0x03)) {
                expanded[outPos++] = bytes[p++];
            }
            prevLemmaEnd = p;
        } else {
            prevIsDelta = false;
            prevPrefixLen = 0;
            prevLemmaStart = p;
            while (p < end && bytes[p] !== 0x01 && bytes[p] !== 0x02 && (!isLiteralForm || bytes[p] !== 0x03)) {
                expanded[outPos++] = bytes[p++];
            }
            prevLemmaEnd = p;
        }
        expanded[outPos++] = 0x22; // '"'
        expanded[outPos++] = 0x2c; // ','
        if (isLiteralForm) {
            if (!isRepeat) {
                ++p; // skip 0x03
            }
            expanded[outPos++] = 0x5b; // '['
            expanded[outPos++] = 0x22; // '"'
            while (p < end && bytes[p] !== 0x01 && bytes[p] !== 0x02) {
                expanded[outPos++] = bytes[p++];
            }
            expanded[outPos++] = 0x22; // '"'
            expanded[outPos++] = 0x5d; // ']'
        } else {
            const form = formBytes[formCode - RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_BASE];
            expanded.set(form, outPos);
            outPos += form.byteLength;
        }
        expanded[outPos++] = 0x5d; // ']'
    }
    expanded[outPos++] = 0x5d; // ']'
    return textDecoder.decode(expanded);
}

/**
 * Decodes the glossary JSON payload of a raw-v6 token binary record, expanding
 * RFC-8259 structured-content control-byte tokens (including 2-byte `0x1f`
 * extended escapes) when a `0x01`–`0x06`, `0x08`, `0x0b`, `0x0c`, or `0x0e` marker is present.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @param {TextDecoder} textDecoder
 * @param {string} [expression='']
 * @returns {string|null}
 */
export function decodeRawTermContentTokenGlossaryJson(bytes, offset, length, textDecoder, expression = '') {
    if (length <= 0 || offset < 0 || offset + length > bytes.byteLength) {
        return null;
    }
    const marker = bytes[offset];
    if (marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_WTY_V2_MARKER) {
        return decodeWtyV2TokenGlossaryJson(bytes, offset, length, textDecoder, '', false);
    }
    if (marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_WTY_V2_RELATIVE_MARKER) {
        return decodeWtyV2TokenGlossaryJson(bytes, offset, length, textDecoder, expression, true);
    }
    if (marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_INFLECTION_MARKER) {
        return decodeInflectionTokenGlossaryJson(bytes, offset, length, textDecoder, '', false);
    }
    if (marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_INFLECTION_RELATIVE_MARKER) {
        return decodeInflectionTokenGlossaryJson(bytes, offset, length, textDecoder, expression, true);
    }
    if (
        marker !== RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_MARKER &&
        marker !== RAW_TERM_CONTENT_TOKEN_GLOSSARY_SPACED_MARKER &&
        marker !== RAW_TERM_CONTENT_TOKEN_GLOSSARY_CONTENT_FIRST_MARKER &&
        marker !== RAW_TERM_CONTENT_TOKEN_GLOSSARY_SPACED_EXT_MARKER &&
        marker !== RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_EXT_MARKER &&
        marker !== RAW_TERM_CONTENT_TOKEN_GLOSSARY_CONTENT_FIRST_EXT_MARKER
    ) {
        return decodeRawTermBytes(bytes.subarray(offset, offset + length), textDecoder);
    }
    if (length < 2) {
        return null;
    }
    const isSpacedExt = marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_SPACED_EXT_MARKER;
    const isCompactExt = marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_EXT_MARKER;
    const isContentFirstExt = marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_CONTENT_FIRST_EXT_MARKER;
    const hasExtTable = isSpacedExt || isCompactExt || isContentFirstExt;
    let table = SPACED_EXT_GLOSSARY_TOKEN_TABLE;
    switch (marker) {
        case RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_MARKER:
            table = COMPACT_GLOSSARY_TOKEN_TABLE;
            break;
        case RAW_TERM_CONTENT_TOKEN_GLOSSARY_SPACED_MARKER:
            table = SPACED_GLOSSARY_TOKEN_TABLE;
            break;
        case RAW_TERM_CONTENT_TOKEN_GLOSSARY_CONTENT_FIRST_MARKER:
            table = CONTENT_FIRST_GLOSSARY_TOKEN_TABLE;
            break;
        case RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_EXT_MARKER:
            table = COMPACT_EXT_GLOSSARY_TOKEN_TABLE;
            break;
        case RAW_TERM_CONTENT_TOKEN_GLOSSARY_CONTENT_FIRST_EXT_MARKER:
            table = CONTENT_FIRST_EXT_GLOSSARY_TOKEN_TABLE;
            break;
    }
    const {bytes: tokenBytes, lengths: tokenLengths} = table;
    let extTable = null;
    if (isSpacedExt) {
        extTable = SPACED_EXT_GLOSSARY_TOKEN_TABLE_2;
    } else if (isCompactExt) {
        extTable = COMPACT_EXT_GLOSSARY_TOKEN_TABLE_2;
    } else if (isContentFirstExt) {
        extTable = CONTENT_FIRST_EXT_GLOSSARY_TOKEN_TABLE_2;
    }
    const extBytes = extTable !== null ? extTable.bytes : null;
    const extLengths = extTable !== null ? extTable.lengths : null;
    const start = offset + 1;
    const end = offset + length;
    let expandedLength = 0;
    for (let i = start; i < end; ++i) {
        const b = bytes[i];
        if (b < 0x20) {
            if (b === 0x09 || b === 0x0a || b === 0x0d) {
                ++expandedLength;
            } else if (hasExtTable && b === RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_ESCAPE) {
                if (i + 1 >= end) { return null; }
                const extIdx = bytes[++i] - RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_BASE;
                if (extIdx < 0 || extLengths === null || extIdx >= extLengths.length) { return null; }
                const extLen = extLengths[extIdx];
                if (extLen === 0) { return null; }
                expandedLength += extLen;
            } else {
                const tokenLen = tokenLengths[b];
                if (tokenLen === 0) { return null; }
                expandedLength += tokenLen;
            }
        } else {
            ++expandedLength;
        }
    }
    let expanded;
    if (expandedLength <= MAX_REUSABLE_TOKEN_GLOSSARY_SCRATCH_BYTES) {
        if (tokenGlossaryDecodeScratch === null || tokenGlossaryDecodeScratch.byteLength < expandedLength) {
            let cap = tokenGlossaryDecodeScratch === null ? 8192 : tokenGlossaryDecodeScratch.byteLength;
            while (cap < expandedLength) { cap *= 2; }
            tokenGlossaryDecodeScratch = new Uint8Array(Math.min(MAX_REUSABLE_TOKEN_GLOSSARY_SCRATCH_BYTES, cap));
        }
        expanded = tokenGlossaryDecodeScratch.subarray(0, expandedLength);
    } else {
        expanded = new Uint8Array(expandedLength);
    }
    let outPos = 0;
    let runStart = start;
    for (let i = start; i < end; ++i) {
        const b = bytes[i];
        if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
            if (i > runStart) {
                const runLen = i - runStart;
                if (runLen <= 32) {
                    for (let k = runStart; k < i; ++k) {
                        expanded[outPos++] = bytes[k];
                    }
                } else {
                    expanded.set(bytes.subarray(runStart, i), outPos);
                    outPos += runLen;
                }
            }
            if (hasExtTable && b === RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_ESCAPE) {
                const extIdx = bytes[++i] - RAW_TERM_CONTENT_TOKEN_GLOSSARY_EXT_BASE;
                const token = /** @type {Uint8Array} */ (/** @type {Uint8Array[]} */ (extBytes)[extIdx]);
                expanded.set(token, outPos);
                outPos += token.byteLength;
                runStart = i + 1;
            } else {
                const token = /** @type {Uint8Array} */ (tokenBytes[b]);
                expanded.set(token, outPos);
                outPos += token.byteLength;
                runStart = i + 1;
            }
        }
    }
    if (end > runStart) {
        const runLen = end - runStart;
        if (runLen <= 32) {
            for (let k = runStart; k < end; ++k) {
                expanded[outPos++] = bytes[k];
            }
        } else {
            expanded.set(bytes.subarray(runStart, end), outPos);
        }
    }
    return textDecoder.decode(expanded);
}

/**
 * @param {Uint8Array} bytes
 * @param {TextDecoder} textDecoder
 * @param {string} [expression='']
 * @returns {{rules: string, definitionTags: string, termTags: string, glossaryJson: string}|null}
 */
export function decodeRawTermContentTokenBinary(bytes, textDecoder, expression = '') {
    const header = decodeRawTermContentTokenHeader(bytes, textDecoder);
    if (header === null) {
        return null;
    }
    const glossaryJson = decodeRawTermContentTokenGlossaryJson(
        bytes,
        header.glossaryJsonOffset,
        header.glossaryJsonLength,
        textDecoder,
        expression,
    );
    if (glossaryJson === null) {
        return null;
    }
    return {rules: header.rules, definitionTags: header.definitionTags, termTags: header.termTags, glossaryJson};
}

/**
 * OPFS range arithmetic uses JavaScript numbers even though offsets are stored
 * as uint64. Reject values that would be rounded or narrowed by that boundary.
 * @param {number} offset
 * @param {number} length
 * @returns {boolean}
 */
function isValidSharedGlossaryRange(offset, length) {
    return (
        Number.isSafeInteger(offset) && offset >= 0 &&
        Number.isSafeInteger(length) && length >= 0 && length < U32_RANGE &&
        Number.isSafeInteger(offset + length)
    );
}

/**
 * TextDecoder rejects shared WASM views in Chromium. Copy only the selected
 * field or glossary, retaining the zero-copy path for ordinary buffers.
 * A shared buffer can exist even when its global constructor is hidden.
 * @param {Uint8Array} bytes
 * @param {TextDecoder} textDecoder
 * @returns {string}
 */
export function decodeRawTermBytes(bytes, textDecoder) {
    return textDecoder.decode(bytes.buffer instanceof ArrayBuffer ? bytes : Uint8Array.from(bytes));
}

/**
 * Length-delimited tag strings preserve a leading U+FEFF as content. Respect
 * the caller's decoding/error policy and restore only a BOM it actually strips.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @param {TextDecoder} textDecoder
 * @returns {string}
 */
function decodeRawTermString(bytes, offset, length, textDecoder) {
    const value = decodeRawTermBytes(bytes.subarray(offset, offset + length), textDecoder);
    if (
        length >= 3 &&
        bytes[offset] === 0xef &&
        bytes[offset + 1] === 0xbb &&
        bytes[offset + 2] === 0xbf &&
        textDecoder.encoding === 'utf-8' &&
        !textDecoder.ignoreBOM
    ) {
        return `\ufeff${value}`;
    }
    return value;
}

/**
 * Scans only short token contents, never subsequent fields or the glossary.
 * Long, escaped, or malformed tokens use JSON parsing instead.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isSimpleJsonStringContent(bytes, start, end) {
    if (
        end - start > JSON_TOKEN_INLINE_SCAN_MAX_BYTES ||
        (
            end - start >= 3 &&
            bytes[start] === 0xef &&
            bytes[start + 1] === 0xbb &&
            bytes[start + 2] === 0xbf
        )
    ) {
        return false;
    }
    for (let i = start; i < end; ++i) {
        const value = bytes[i];
        if (value === 0x5c || value === 0x22 || value < 0x20) { return false; }
    }
    return true;
}
