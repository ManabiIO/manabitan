/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {readFile} from 'node:fs/promises';
import {beforeAll, describe, expect, test} from 'vitest';
import {decodeRawTermContentTokenGlossaryJson} from '../ext/js/dictionary/raw-term-content.js';
import {
    createNativeCompactKanaDecoder,
    createNativeSortedFcBucketDecoder,
    createNativeSortedFcBucketExactQuerier,
    createNativeSortedFcBucketKeyExtractor,
} from '../ext/js/dictionary/term-lookup-native-validation.js';
import {
    decodeCompactKanaLookupKeys,
    registerNativeLookupIndexAccelerators,
} from '../ext/js/dictionary/term-lookup-index.js';
import {
    parseTermBankWithWasmColumnChunks,
    setTermBankWasmModule,
    validateAndPackCompressedZipMediaBatchWebpCompactWasm,
    validateAndPackRawZipMediaBatchWebpCompactWasm,
    withColumnarContentBlocksNative,
} from '../ext/js/dictionary/term-bank-wasm-parser.js';
import {computeGenerationMediaCrc} from '../ext/js/dictionary/dictionary-generation-media-store.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});

/** @type {WebAssembly.Instance} */
let parserInstance;
/** @type {WebAssembly.Instance} */
let validatorInstance;
/** @type {import('core').SafeAny} */
let parserExports;

beforeAll(async () => {
    const [parserBytes, validatorBytes] = await Promise.all([
        readFile(new URL('../dev/data/dictionary-wasm/term-bank-parser.wasm', import.meta.url)),
        readFile(new URL('../dev/data/dictionary-wasm/term-lookup-compact-validator.wasm', import.meta.url)),
    ]);
    const parserModule = await WebAssembly.compile(parserBytes);
    setTermBankWasmModule(parserModule);
    parserInstance = await WebAssembly.instantiate(parserModule);
    validatorInstance = (await WebAssembly.instantiate(validatorBytes)).instance;
    parserExports = parserInstance.exports;
    const decodeCompactKana = createNativeCompactKanaDecoder(validatorInstance);
    registerNativeLookupIndexAccelerators(decodeCompactKana !== null ? {decodeCompactKana} : null);
});

/**
 * Encodes a structured-content glossary JSON string using the production WASM
 * parser (`parseTermBankWithWasmColumnChunks` with `emitTokenBinaryContent: true`)
 * and returns its raw glossary payload bytes (including the format marker).
 * @param {string} glossaryJson
 * @returns {Promise<Uint8Array>}
 */
async function encodeTokenGlossary(glossaryJson) {
    const bankBytes = encoder.encode(`[["expr","read","","",0,${glossaryJson},0,""]]`);
    /** @type {Uint8Array|null} */
    let encodedRow = null;
    await parseTermBankWithWasmColumnChunks(
        [bankBytes],
        3,
        (chunk) => {
            if (chunk.contentBytesBuffer instanceof Uint8Array && chunk.contentMetaList instanceof Uint32Array) {
                const start = chunk.contentMetaList[0] + (chunk.contentBytesBaseOffset ?? 0);
                const len = chunk.contentMetaList[1];
                encodedRow = Uint8Array.from(chunk.contentBytesBuffer.subarray(start, start + len));
            } else if (chunk.contentBytesList.length > 0) {
                encodedRow = Uint8Array.from(chunk.contentBytesList[0]);
            }
        },
        1,
        {
            computeContentHashes: true,
            emitContentSlab: true,
            emitTokenBinaryContent: true,
            singleChunk: true,
            prepareLookupIndexes: false,
        },
    );
    expect(encodedRow).not.toBeNull();
    if (encodedRow === null) { throw new Error('Expected encoded token row'); }
    const row = /** @type {Uint8Array} */ (encodedRow);
    // Skip "MBR6" + 3 NUL-terminated JSON string tokens (rules, defTags, termTags).
    let pos = 4;
    let nuls = 0;
    while (pos < row.byteLength && nuls < 3) {
        if (row[pos++] === 0) { ++nuls; }
    }
    expect(nuls).toBe(3);
    return row.subarray(pos);
}

/**
 * Reference bit-by-bit VP8 header packer matching the pre-Wave-11J loop.
 * @param {Uint8Array} header24
 * @param {Uint8Array} mask24
 * @returns {Uint8Array}
 */
function referencePackBits(header24, mask24) {
    let nbits = 0;
    /** @type {number[]} */
    const bitByte = [];
    /** @type {number[]} */
    const bitShift = [];
    for (let j = 0; j < 24; ++j) {
        let m = mask24[j];
        while (m !== 0) {
            const b = Math.clz32(m & -m) ^ 31;
            bitByte.push(j);
            bitShift.push(b);
            ++nbits;
            m &= m - 1;
        }
    }
    const packedBytes = (nbits + 7) >> 3;
    const dst = new Uint8Array(packedBytes);
    for (let t = 0; t < nbits; ++t) {
        dst[t >> 3] |= ((header24[bitByte[t]] >> bitShift[t]) & 1) << (t & 7);
    }
    return dst;
}

/**
 * Builds a minimal valid RIFF/VP8 buffer from a 24-byte header + payload.
 * @param {Uint8Array} hdr24
 * @param {Uint8Array} payload
 * @returns {Uint8Array}
 */
function makeWebpFromHeader24(hdr24, payload) {
    const vp8Len = 27 + payload.byteLength;
    const pad = vp8Len & 1;
    const total = 20 + vp8Len + pad;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46464952, true); // RIFF
    dv.setUint32(4, total - 8, true);
    dv.setUint32(8, 0x50424557, true); // WEBP
    dv.setUint32(12, 0x20385056, true); // VP8
    dv.setUint32(16, vp8Len, true);
    out[20] = hdr24[0];
    out[21] = hdr24[1];
    out[22] = hdr24[2];
    out[23] = 0x9d;
    out[24] = 0x01;
    out[25] = 0x2a;
    out.set(hdr24.subarray(3, 24), 26);
    out.set(payload, 47);
    return out;
}

/**
 * Front-codes a sorted list of UTF-8 key buffers.
 * @param {Uint8Array[]} keys
 * @returns {Uint8Array}
 */
function encodeSortedFc(keys) {
    /** @type {number[]} */
    const out = [];
    for (let i = 0; i < keys.length; ++i) {
        let shared = 0;
        if (i > 0) {
            const prev = keys[i - 1];
            const lim = Math.min(255, prev.byteLength, keys[i].byteLength);
            while (shared < lim && prev[shared] === keys[i][shared]) { ++shared; }
        }
        const suf = keys[i].subarray(shared);
        out.push(shared);
        let len = suf.byteLength;
        while (len >= 0x80) {
            out.push((len & 0x7f) | 0x80);
            len >>>= 7;
        }
        out.push(len);
        for (const b of suf) { out.push(b); }
    }
    return new Uint8Array(out);
}

describe('Wave 11J WASM tokenization, SIMD, bitpacking, and Zstd', () => {
    test('0x04 spaced-ext followup tokens (0x43..0x49) compress and round-trip losslessly', async () => {
        const glossary = JSON.stringify([
            {
                type: 'structured-content',
                content: [
                    {tag: 'span', title: 'noun (common) (futsuumeishi)', data: {class: 'tag', code: 'n', content: 'part-of-speech-info'}, content: 'noun'},
                    {tag: 'span', title: 'spelling and reading variants', data: {class: 'tag', content: 'forms-label'}, content: 'forms'},
                    {tag: 'span', title: 'Ichidan verb', data: {class: 'tag', code: 'v1', content: 'part-of-speech-info'}, content: 'v1'},
                    {tag: 'span', title: 'usually written using kana alone', data: {class: 'tag', code: 'uk', content: 'misc-info'}, content: 'uk'},
                    {tag: 'span', title: 'computing', data: {class: 'tag', code: 'comp', content: 'field-info'}, content: 'comp'},
                    {tag: 'span', title: 'Kansai-ben', data: {class: 'tag', code: 'ksb', content: 'dialect-info'}, content: 'ksb'},
                    {tag: 'span', title: 'custom tag', data: {class: 'tag', code: 'x', content: 'other-info'}, content: 'other'},
                    {tag: 'span', title: 'simple title', content: 'hello'},
                    {tag: 'span', lang: 'en', content: 'world'},
                    {tag: 'span', lang: 'ja', content: ['a', 'b']},
                    {tag: 'a', lang: 'ja', href: '?query=abc', content: 'link'},
                    {tag: 'a', href: '?query=def', content: ['arr']},
                    {tag: 'a', href: 'https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=12345', content: 'jm'},
                    {tag: 'a', href: 'https://tatoeba.org/en/sentences/show/999', content: 'tat'},
                    {tag: 'a', href: 'https://example.org', content: 'ex'},
                    {tag: 'div', data: {content: 'custom-div'}, content: 'text'},
                    {tag: 'span', title: 'escaped\\quote', data: {class: 'tag', code: 'n', content: 'part-of-speech-info'}, content: 'esc'},
                    {tag: 'span', title: 'ctrl\tchar', data: {class: 'tag', code: 'n\\x', content: 'part-of-speech-info'}, content: 'ctrl'},
                    {tag: 'span', title: 'tail', content: 'z'},
                ],
            },
        ], null, 1)
            .replace(/\n\s*/g, ' ')
            .replace(/\[\s+/g, '[')
            .replace(/\s+\]/g, ']')
            .replace(/\{\s+/g, '{')
            .replace(/\s+\}/g, '}');
        // Also test a pure Jitendex-style single-space JSON string directly.
        const jitendexSample = [
            '[{"type": "structured-content", "content": [',
            '{"tag": "span", "title": "noun (common) (futsuumeishi)", "data": {"class": "tag", "code": "n", "content": "part-of-speech-info"}, "content": "noun"}, ',
            '{"tag": "span", "title": "spelling and reading variants", "data": {"class": "tag", "content": "forms-label"}, "content": "forms"}, ',
            '{"tag": "span", "title": "Ichidan verb", "data": {"class": "tag", "code": "v1", "content": "part-of-speech-info"}, "content": "v1"}, ',
            '{"tag": "span", "title": "usually kana", "data": {"class": "tag", "code": "uk", "content": "misc-info"}, "content": "uk"}, ',
            '{"tag": "span", "title": "computing", "data": {"class": "tag", "code": "comp", "content": "field-info"}, "content": "comp"}, ',
            '{"tag": "span", "title": "Kansai-ben", "data": {"class": "tag", "code": "ksb", "content": "dialect-info"}, "content": "ksb"}, ',
            '{"tag": "span", "title": "partial", "data": {"class": "tag", "code": "custom", "content": "other-info"}, "content": "other"}, ',
            '{"tag": "span", "title": "esc\\\\q", "data": {"class": "tag", "code": "n", "content": "part-of-speech-info"}, "content": "e"}, ',
            '{"tag": "span", "title": "partial2", "data": {"class": "tag", "code": "a\\\\b", "content": "misc-info"}, "content": "p2"}, ',
            '{"tag": "span", "lang": "en", "content": "ok"}, ',
            '{"tag": "span", "lang": "ja", "content": "ok2"}, ',
            '{"tag": "a", "lang": "ja", "href": "?query=nihon", "content": "日本"}, ',
            '{"tag": "a", "href": "?query=hon", "content": ["本"]}, ',
            '{"tag": "a", "href": "https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=100", "content": "jm"}, ',
            '{"tag": "a", "href": "https://tatoeba.org/en/sentences/show/200", "content": "t"}, ',
            '{"tag": "a", "href": "https://example.test", "content": "u"}, ',
            '{"tag": "span", "title": "scalar tail", "content": "end"}]}]',
        ].join('');
        for (const sample of [jitendexSample, glossary]) {
            const payload = await encodeTokenGlossary(sample);
            expect(payload[0]).toBe(0x04);
            expect(decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, decoder)).toBe(sample);
        }
        const payload = await encodeTokenGlossary(jitendexSample);
        /** @type {Set<number>} */
        const seenExt = new Set();
        for (let i = 1; i < payload.byteLength - 1; ++i) {
            if (payload[i] === 0x1f) {
                seenExt.add(payload[i + 1]);
                ++i;
            }
        }
        // Verify non-shadowed 0x20/0x22/0x32, inlined 0x33/0x37, and all new followup codes 0x43..0x49 fired.
        for (const code of [0x20, 0x22, 0x32, 0x33, 0x37, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49]) {
            expect(seenExt.has(code), `expected 0x1f 0x${code.toString(16)} to be emitted`).toBe(true);
        }
        // Scalar tail followup test: structured-content glossary ending right in the tail loop.
        const tailSample = '[{"type": "structured-content", "content": [{"tag": "span", "title": "t", "content": "x"}]}]';
        const tailPayload = await encodeTokenGlossary(tailSample);
        expect(tailPayload[0]).toBe(0x04);
        expect(decodeRawTermContentTokenGlossaryJson(tailPayload, 0, tailPayload.byteLength, decoder)).toBe(tailSample);
        expect(tailPayload.byteLength).toBeLessThan(encoder.encode(tailSample).byteLength);
    });

    test('0x05 compact-ext inline tags match slow table with exact precedence', async () => {
        const sample = [
            '[{"type":"structured-content","content":[',
            '{"tag":"span","title":"noun","data":{"content":"tag","category":"partOfSpeech"},"content":"n"},',
            '{"tag":"span","content":"plain"},',
            '{"tag":"span","data":{"content":"bold-text"},"content":"b"},',
            '{"tag":"span","data":{"content":"other"},"content":"o"},',
            '{"tag":"span","data":{"name":"語釈"},"content":"djs"},',
            '{"tag":"span","style":{"color":"red"},"content":"s"},',
            '{"tag":"li","content":[{"tag":"div","content":["nested"]}]},',
            '{"tag":"li","content":["arr"]},',
            '{"tag":"li","content":"str"},',
            '{"tag":"div","content":[{"tag":"div","data":{"content":"tags"},"content":["t"]}]},',
            '{"tag":"div","content":["dc"]},',
            '{"tag":"div","data":{"content":"extra-info"},"content":{"tag":"div","data":{"content":"example-sentence"},"content":[{"tag":"div","data":{"content":"example-sentence-a"},"lang":"en","content":["ex"]}]}},',
            '{"tag":"div","data":{"content":"backlink"},"content":[{"tag":"a","href":"https://en.wiktionary.org/wiki/test","content":"bl"}]},',
            '{"tag":"div","data":{"content":"tags"},"content":["tg"]},',
            '{"tag":"div","data":{"content":"preamble"},"content":["pr"]},',
            '{"tag":"div","data":{"content":"related-words"},"lang":"en","content":["rw"]},',
            '{"tag":"div","data":{"content":"synonyms"},"content":{"tag":"ul","data":{"content":"synonyms-list"},"content":["sy"]}},',
            '{"tag":"div","data":{"content":"antonyms"},"content":{"tag":"ul","data":{"content":"antonyms-list"},"content":["an"]}},',
            '{"tag":"div","data":{"content":"misc"},"content":"m"},',
            '{"tag":"details","data":{"content":"details-entry-other"},"content":"dt"},',
            '{"tag":"summary","data":{"content":"summary-entry"},"content":"sm"},',
            '{"tag":"a","href":"https://kaikki.org/dictionary/English/meaning/word","content":"k"},',
            '{"tag":"a","href":"https://en.wiktionary.org/wiki/word","content":"w"},',
            '{"tag":"a","href":"https://example.org","content":"e"},',
            '{"tag":"ol","data":{"content":"glosses"},"lang":"en","content":["g"]}]}]',
        ].join('');
        const payload = await encodeTokenGlossary(sample);
        expect(payload[0]).toBe(0x05);
        expect(decodeRawTermContentTokenGlossaryJson(payload, 0, payload.byteLength, decoder)).toBe(sample);
    });

    test('v5 word-level VP8 bitpacking matches bit-by-bit reference across mask shapes', async () => {
        /** @type {Array<{name: string, masks: number[]}>} */
        const cases = [
            {name: 'single-bit sparse', masks: [0x01, 0, 0x80, 0, 0, 0, 0, 0, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x04]},
            {name: 'contiguous multi-bit', masks: [0x0f, 0x3c, 0xfe, 0x70, 0, 0, 0, 0, 0x03, 0xc0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]},
            {name: 'non-contiguous alternating', masks: [0x55, 0xaa, 0x99, 0x81, 0, 0, 0x24, 0, 0, 0x42, 0, 0, 0x18, 0, 0, 0x33, 0, 0, 0, 0, 0, 0, 0, 0]},
            {name: 'full-byte 0xff mixed', masks: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x55, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]},
            {name: 'wide >120 bits', masks: [0xff, 0xff, 0xff, 0xff, 0xff, 0xaa, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f, 0xfe, 0x55, 0x01, 0, 0, 0, 0, 0, 0, 0, 0]},
        ];
        const payload = new Uint8Array(64);
        for (let i = 0; i < payload.length; ++i) { payload[i] = (i * 37) & 0xff; }

        for (let c = 0; c < cases.length; ++c) {
            const masks = Uint8Array.from(cases[c].masks);
            const count = 8;
            /** @type {Uint8Array[]} */
            const hdrs = [];
            /** @type {Uint8Array[]} */
            const webps = [];
            for (let k = 0; k < count; ++k) {
                const hdr = new Uint8Array(24);
                for (let j = 0; j < 24; ++j) {
                    const base = (0x20 + j * 3) & ~masks[j];
                    // Ensure every bit in masks[j] sees both 0 and 1 across entries.
                    const vary = k === 0 ? 0 : (k === 1 ? masks[j] : (((k * 0x5d + j * 0x1b) & 0xff) & masks[j]));
                    hdr[j] = base | vary;
                }
                hdrs.push(hdr);
                webps.push(makeWebpFromHeader24(hdr, payload));
            }
            const offsets = new Float64Array(count);
            const compressedSizes = new Uint32Array(count);
            const uncompressedSizes = new Uint32Array(count);
            const compressionMethods = new Uint8Array(count);
            const signatures = new Uint32Array(count);
            const rawFilenameOffsets = new Uint32Array(count + 1);
            /** @type {Uint8Array[]} */
            const rawNameParts = [];
            /** @type {Uint8Array[]} */
            const rawZipParts = [];
            let zipCursor = 0;
            let nameCursor = 0;
            const sources = webps.map((bytes, k) => {
                const crc = computeGenerationMediaCrc(bytes);
                const nameBytes = encoder.encode(`img/m${c}_${k}.webp`);
                rawNameParts.push(nameBytes);
                rawFilenameOffsets[k] = nameCursor;
                nameCursor += nameBytes.byteLength;
                const localHdr = new Uint8Array(30 + nameBytes.byteLength);
                const hdrDv = new DataView(localHdr.buffer);
                hdrDv.setUint32(0, 0x04034b50, true);
                hdrDv.setUint16(8, 0, true);
                hdrDv.setUint32(18, bytes.byteLength, true);
                hdrDv.setUint16(26, nameBytes.byteLength, true);
                localHdr.set(nameBytes, 30);
                offsets[k] = zipCursor;
                compressedSizes[k] = bytes.byteLength;
                uncompressedSizes[k] = bytes.byteLength;
                compressionMethods[k] = 0;
                signatures[k] = crc;
                rawZipParts.push(localHdr, bytes);
                zipCursor += localHdr.byteLength + bytes.byteLength;
                return {
                    bytes,
                    compressionMethod: /** @type {0} */ (0),
                    compressedSize: bytes.byteLength,
                    uncompressedSize: bytes.byteLength,
                    signature: crc,
                };
            });
            rawFilenameOffsets[count] = nameCursor;
            const rawFilenamesData = new Uint8Array(nameCursor);
            for (let k = 0; k < count; ++k) { rawFilenamesData.set(rawNameParts[k], rawFilenameOffsets[k]); }
            const rawBytes = new Uint8Array(zipCursor);
            let zOff = 0;
            for (const part of rawZipParts) {
                rawBytes.set(part, zOff);
                zOff += part.byteLength;
            }
            const blockIds = new Uint32Array(count);
            const packed = await validateAndPackCompressedZipMediaBatchWebpCompactWasm(
                sources,
                null,
                0,
                blockIds,
            );
            const fused = await validateAndPackRawZipMediaBatchWebpCompactWasm({
                rawBytes,
                baseOffset: 0,
                offsets,
                compressedSizes,
                uncompressedSizes,
                compressionMethods,
                signatures,
                rawFilenamesData,
                rawFilenameOffsets,
                start: 0,
                end: count,
                blockIds,
            });
            expect(fused.status, cases[c].name).toBe('ok');
            if (fused.status !== 'ok') { continue; }
            expect(fused.bytes, cases[c].name).toEqual(packed.bytes);
            expect(fused.modesAndLengths, cases[c].name).toEqual(packed.modesAndLengths);
            expect(fused.blockTemplateIds, cases[c].name).toEqual(packed.blockTemplateIds);
            expect(fused.blockTemplates, cases[c].name).toEqual(packed.blockTemplates);
            expect(packed.blockTemplateIds, cases[c].name).toEqual(new Uint32Array([0]));
            expect(packed.blockTemplates?.byteLength, cases[c].name).toBe(48);
            const outMask = /** @type {Uint8Array} */ (packed.blockTemplates).subarray(24, 48);
            expect(outMask, cases[c].name).toStrictEqual(masks);
            let cursor = 0;
            for (let k = 0; k < count; ++k) {
                const len = packed.modesAndLengths[k] & 0x3fff;
                const expectedPacked = referencePackBits(hdrs[k], masks);
                const actualPacked = packed.bytes.subarray(cursor, cursor + expectedPacked.byteLength);
                expect(actualPacked, `${cases[c].name} entry ${k}`).toStrictEqual(expectedPacked);
                expect(packed.bytes.subarray(cursor + expectedPacked.byteLength, cursor + len)).toStrictEqual(payload);
                cursor += len;
            }
            expect(cursor).toBe(packed.bytes.byteLength);
        }
    });

    test('unrolled Katakana and CJK compact_kana encode/decode round-trip and reject invalid UTF-8', () => {
        const samples = [
            'アイウエオ',
            'アイウエオカ',
            'パピプペポァィゥェォー・',
            '日本語辞書漢字検索文字',
            '日本語辞書漢字検索文字例',
            'カタカナとひらがなと漢字ABC123。、・「」',
            'ア漢字イ漢字ウひらがなエオカキクケコ'.repeat(8),
        ];
        for (const text of samples) {
            const utf8 = encoder.encode(text);
            parserExports.wasm_reset_heap();
            const srcPtr = parserExports.wasm_alloc(utf8.byteLength) >>> 0;
            const dstPtr = parserExports.wasm_alloc(utf8.byteLength) >>> 0;
            new Uint8Array(parserExports.memory.buffer, srcPtr, utf8.byteLength).set(utf8);
            const encLen = parserExports.encode_compact_kana_utf8(srcPtr, utf8.byteLength, dstPtr);
            expect(encLen).toBeGreaterThan(0);
            expect(encLen).toBeLessThanOrEqual(utf8.byteLength);
            const encoded = Uint8Array.from(new Uint8Array(parserExports.memory.buffer, dstPtr, encLen));
            expect(decodeCompactKanaLookupKeys(encoded, utf8.byteLength)).toStrictEqual(utf8);
            const decodeCompactKana = createNativeCompactKanaDecoder(validatorInstance);
            expect(decodeCompactKana).not.toBeNull();
            expect(decodeCompactKana?.(encoded, utf8.byteLength)).toStrictEqual(utf8);
        }
        // Malformed Katakana continuation inside the 2x unrolled path.
        const badKata = new Uint8Array([0xe3, 0x82, 0xa2, 0xe3, 0x83, 0x00]);
        parserExports.wasm_reset_heap();
        const bkSrc = parserExports.wasm_alloc(badKata.byteLength) >>> 0;
        const bkDst = parserExports.wasm_alloc(badKata.byteLength) >>> 0;
        new Uint8Array(parserExports.memory.buffer, bkSrc, badKata.byteLength).set(badKata);
        expect(parserExports.encode_compact_kana_utf8(bkSrc, badKata.byteLength, bkDst)).toBe(-1);

        // Malformed CJK continuation inside the 2x unrolled path.
        const badCjk = new Uint8Array([0xe6, 0x97, 0xa5, 0xe6, 0x20, 0xac]);
        parserExports.wasm_reset_heap();
        const bcSrc = parserExports.wasm_alloc(badCjk.byteLength) >>> 0;
        const bcDst = parserExports.wasm_alloc(badCjk.byteLength) >>> 0;
        new Uint8Array(parserExports.memory.buffer, bcSrc, badCjk.byteLength).set(badCjk);
        expect(parserExports.encode_compact_kana_utf8(bcSrc, badCjk.byteLength, bcDst)).toBe(-1);

        // Malformed compact Katakana and CJK in decodeCompactKana 2x unrolled paths.
        const decodeCompactKana = createNativeCompactKanaDecoder(validatorInstance);
        expect(decodeCompactKana?.(new Uint8Array([0xc0, 0xa2, 0xc1, 0x41]), 6)).toBeNull();
        expect(decodeCompactKana?.(new Uint8Array([0xe6, 0x97, 0xa5, 0xe6, 0x20, 0xac]), 6)).toBeNull();
    });

    test('pack_columnar_content_blocks split-meta preserves exact cached NUL-delimited meta parts', () => {
        const count = 160;
        /** @type {Uint8Array[]} */
        const records = [];
        /** @type {Array<[string, string, string, string]>} */
        const expected = [];
        let totalBytes = 0;
        for (let i = 0; i < count; ++i) {
            // Coprime moduli (11, 7, 5) yield 385 distinct triples, so all 160 are unique
            // while split tables only hold 11 + 7 + 5 = 23 strings (< 160).
            const rules = `v${i % 11}`;
            const defTags = `d${i % 7}`;
            const termTags = `t${i % 5}`;
            const gloss = `["meaning ${i}"]`;
            const rec = encoder.encode(`MBR6"${rules}"\0"${defTags}"\0"${termTags}"\0${gloss}`);
            records.push(rec);
            expected.push([`"${rules}"`, `"${defTags}"`, `"${termTags}"`, gloss]);
            totalBytes += rec.byteLength;
        }
        const source = new Uint8Array(totalBytes);
        const contentMeta = new Uint32Array(count * 4);
        let pos = 0;
        for (let i = 0; i < count; ++i) {
            source.set(records[i], pos);
            contentMeta[i * 4] = pos;
            contentMeta[i * 4 + 1] = records[i].byteLength;
            contentMeta[i * 4 + 2] = i + 1;
            contentMeta[i * 4 + 3] = i + 1001;
            pos += records[i].byteLength;
        }
        const result = withColumnarContentBlocksNative(parserExports, {
            source,
            contentMeta,
            uniqueRowIndexes: new Uint32Array(0),
            uniqueCount: count,
            useUniqueMeta: true,
            targetBytes: 256 * 1024,
            compactDedup: false,
            noNulGuaranteed: true,
            compactKana: false,
        }, (packed) => ({
            blockCount: packed.blockUncompressedLengths.length,
            bytes: Uint8Array.from(packed.packedBuffer),
            blockLengths: Uint32Array.from(packed.blockUncompressedLengths),
        }));
        expect(result).not.toBeNull();
        if (result === null) { return; }
        expect(result.blockCount).toBe(1);
        const block = result.bytes.subarray(0, result.blockLengths[0]);
        const dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
        expect(dv.getUint32(0, true)).toBe(0x3543424d); // 'MBC5'
        expect(dv.getUint32(4, true)).toBe(count);
        const flags = dv.getUint32(20, true);
        expect((flags & 0x40000000) !== 0).toBe(true); // split meta enabled
        const metaTableBytes = dv.getUint32(12, true);
        const rCount = dv.getUint32(24, true);
        const dCount = dv.getUint32(28, true);
        const tCount = dv.getUint32(32, true);
        /**
         * @param {number} start
         * @param {number} n
         * @returns {{values: string[], next: number}}
         */
        const readTable = (start, n) => {
            /** @type {string[]} */
            const values = [];
            let p = start;
            for (let k = 0; k < n; ++k) {
                const s = p;
                while (block[p] !== 0) { ++p; }
                values.push(decoder.decode(block.subarray(s, p)));
                ++p;
            }
            return {values, next: p};
        };
        const rt = readTable(36, rCount);
        const dt = readTable(rt.next, dCount);
        const tt = readTable(dt.next, tCount);
        expect(tt.next).toBe(24 + metaTableBytes);
        const idsStart = 24 + metaTableBytes;
        const rIdsLen = dv.getUint32(idsStart, true);
        const dIdsLen = dv.getUint32(idsStart + 4, true);
        const tIdsLen = dv.getUint32(idsStart + 8, true);
        /**
         * @param {number} start
         * @param {number} len
         * @returns {number[]}
         */
        const readLebs = (start, len) => {
            /** @type {number[]} */
            const out = [];
            let p = start;
            const end = start + len;
            while (p < end) {
                let v = 0;
                let shift = 0;
                for (;;) {
                    const b = block[p++];
                    v |= (b & 0x7f) << shift;
                    if ((b & 0x80) === 0) { break; }
                    shift += 7;
                }
                out.push(v);
            }
            return out;
        };
        const rIds = readLebs(idsStart + 12, rIdsLen);
        const dIds = readLebs(idsStart + 12 + rIdsLen, dIdsLen);
        const tIds = readLebs(idsStart + 12 + rIdsLen + dIdsLen, tIdsLen);
        for (let i = 0; i < count; ++i) {
            expect(rt.values[rIds[i]]).toBe(expected[i][0]);
            expect(dt.values[dIds[i]]).toBe(expected[i][1]);
            expect(tt.values[tIds[i]]).toBe(expected[i][2]);
        }
    });

    test('SORTED_FC fast paths handle 1..20 byte suffixes and multi-byte suffix_len varints', () => {
        const longSuffix = 'z'.repeat(160);
        const rawKeys = [
            'a',
            'ab',
            'abcd',
            'abcdef',
            'abcdefgh',
            'abcdefghijk',
            'abcdefghijklmno',
            'abcdefghijklmnopqrst',
            `b_${longSuffix}`,
            `c_${'x'.repeat(128)}`,
            'd_end',
        ];
        const keys = rawKeys.map((s) => encoder.encode(s));
        const fc = encodeSortedFc(keys);
        const decodeFc = createNativeSortedFcBucketDecoder(validatorInstance);
        const queryFc = createNativeSortedFcBucketExactQuerier(validatorInstance);
        const extractFc = createNativeSortedFcBucketKeyExtractor(validatorInstance);
        expect(decodeFc).not.toBeNull();
        expect(queryFc).not.toBeNull();
        expect(extractFc).not.toBeNull();

        const decoded = decodeFc?.({
            fc,
            bucketKeyCount: keys.length,
            maxKeyLen: 256,
            maxTotalKeyBytes: 4096,
            expectedFirstKey: keys[0],
            nextFirstKey: encoder.encode('z'),
        });
        expect(decoded).not.toBeNull();
        if (decoded !== null && decoded !== void 0) {
            for (let i = 0; i < keys.length; ++i) {
                expect(decoded.keyBytes.subarray(decoded.keyOffsets[i], decoded.keyOffsets[i + 1])).toStrictEqual(keys[i]);
            }
        }
        const queries = [keys[0], keys[3], keys[7], keys[8], keys[9], encoder.encode('d_missing')];
        const qRes = queryFc?.({
            fc,
            bucketKeyCount: keys.length,
            maxKeyLen: 256,
            expectedFirstKey: keys[0],
            nextFirstKey: encoder.encode('z'),
            sortedQueries: queries,
            skipValidation: false,
        });
        expect(qRes?.matched).toBe(5);
        expect([...(qRes?.localIds ?? [])]).toStrictEqual([0, 3, 7, 8, 9, 0xffffffff]);

        const extRes = extractFc?.({
            fc,
            bucketKeyCount: keys.length,
            maxKeyLen: 256,
            expectedFirstKey: keys[0],
            nextFirstKey: encoder.encode('z'),
            sortedLocalIds: [1, 4, 8, 9, 10],
            skipValidation: false,
        });
        expect(extRes).not.toBeNull();
        if (extRes !== null && extRes !== void 0) {
            const want = [keys[1], keys[4], keys[8], keys[9], keys[10]];
            for (let i = 0; i < want.length; ++i) {
                expect(extRes.keyBytes.subarray(extRes.offsets[i], extRes.offsets[i + 1])).toStrictEqual(want[i]);
            }
        }
    });

    test('zstd-wasm multi-level dictless CCtx cache round-trips and frees cleanly', async () => {
        const zstdMod = await import('../ext/lib/zstd-wasm.js');
        const wasmBytes = await readFile(new URL('../ext/lib/zstd.wasm', import.meta.url));
        const compiled = await WebAssembly.compile(wasmBytes);
        await zstdMod.init('/lib/zstd.wasm', compiled);

        const cctx = zstdMod.createCCtx();
        const emptyDict = new Uint8Array(0);
        const small = encoder.encode('日本語の辞書データです。'.repeat(120));
        const large = encoder.encode('structured content repeating block '.repeat(2400));
        try {
            // Switch across >4 dictless configs (primary + 3 secondary + eviction fallback).
            const levels = [
                {level: 5, data: small},
                {level: 3, data: small},
                {level: 1, data: large},
                {level: 4, data: large},
                {level: 6, data: small},
                {level: -1, data: small},
                {level: -2, data: small},
                {level: 4, data: small},
                {level: 5, data: small},
            ];
            for (const {level, data} of levels) {
                const compressed = zstdMod.compressUsingDictWithPrefix(cctx, data, emptyDict, 0, level, false);
                expect(zstdMod.decompress(compressed)).toStrictEqual(data);
            }
            const prepSingle = zstdMod.prepareSpanCompression(
                cctx,
                large,
                new Uint32Array([0, 100]),
                new Uint32Array([100, large.byteLength - 100]),
                large.byteLength,
                emptyDict,
                0,
                5,
                false,
            );
            const singleOut = zstdMod.finishPreparedSpanCompression(prepSingle);
            expect(zstdMod.decompress(singleOut)).toStrictEqual(large);

            const half = large.byteLength >> 1;
            const prepBatch = zstdMod.prepareBatchSpanCompression(
                cctx,
                large,
                new Uint32Array([0, half]),
                new Uint32Array([half, large.byteLength - half]),
                new Uint32Array([half, large.byteLength - half]),
                emptyDict,
                0,
                3,
                false,
            );
            const batchOut = zstdMod.finishPreparedBatchSpanCompression(prepBatch);
            const len0 = batchOut.blockCompressedLengths[0];
            expect(zstdMod.decompress(batchOut.bytes.subarray(0, len0))).toStrictEqual(large.subarray(0, half));
            expect(zstdMod.decompress(batchOut.bytes.subarray(len0))).toStrictEqual(large.subarray(half));
        } finally {
            zstdMod.freeCCtx(cctx);
        }
    });
});
