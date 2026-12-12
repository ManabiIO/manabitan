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
const U32_RANGE = 0x100000000;
const JSON_TOKEN_INLINE_SCAN_MAX_BYTES = 64;

/**
 * Builds dense 32-entry lookup tables for RFC-8259 control-byte JSON tokens.
 * @param {Array<[number, string]>} entries
 * @returns {{bytes: Array<Uint8Array|null>, lengths: Uint8Array}}
 */
function buildGlossaryTokenTable(entries) {
    const encoder = new TextEncoder();
    /** @type {Array<Uint8Array|null>} */
    const bytes = new Array(32).fill(null);
    const lengths = new Uint8Array(32);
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

export const RAW_TERM_CONTENT_BLOCK_REFERENCE_BYTES = 28;

export const RAW_TERM_CONTENT_COMPACT_BLOCK_REFERENCE_BYTES = 20;

export const RAW_TERM_CONTENT_PACKED_BLOCK_REFERENCE_BYTES = 4;

export const RAW_TERM_CONTENT_PACKED_BLOCK_HEADER_BYTES = 16;

export const RAW_TERM_CONTENT_PACKED_BLOCK_MAX_GROUP_ENTRIES = 4096;

export const RAW_TERM_CONTENT_PACKED_BLOCK_MAX_ENTRY_OFFSET = 0xfffff;

export const RAW_TERM_CONTENT_DICT_NAME = 'raw-v2';

export const RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME = 'raw-v3';

export const RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME = 'raw-v4';

export const RAW_TERM_CONTENT_TOKEN_DICT_NAME = 'raw-v6';

export const RAW_TERM_CONTENT_BLOCK_DICT_NAME_PREFIX = 'raw-block-v1';

export const RAW_TERM_CONTENT_DIRECT_BLOCK_DICT_NAME_PREFIX = 'raw-block-v2';

export const RAW_TERM_CONTENT_PACKED_BLOCK_DICT_NAME_PREFIX = 'raw-block-v3';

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

/**
 * Decodes the glossary JSON payload of a raw-v6 token binary record, expanding
 * RFC-8259 structured-content control-byte tokens when a 0x01 or 0x02 marker
 * is present.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @param {TextDecoder} textDecoder
 * @returns {string|null}
 */
export function decodeRawTermContentTokenGlossaryJson(bytes, offset, length, textDecoder) {
    if (length <= 0 || offset < 0 || offset + length > bytes.byteLength) {
        return null;
    }
    const marker = bytes[offset];
    if (
        marker !== RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_MARKER &&
        marker !== RAW_TERM_CONTENT_TOKEN_GLOSSARY_SPACED_MARKER
    ) {
        return decodeRawTermBytes(bytes.subarray(offset, offset + length), textDecoder);
    }
    if (length < 2) {
        return null;
    }
    const table = marker === RAW_TERM_CONTENT_TOKEN_GLOSSARY_COMPACT_MARKER ?
        COMPACT_GLOSSARY_TOKEN_TABLE :
        SPACED_GLOSSARY_TOKEN_TABLE;
    const {bytes: tokenBytes, lengths: tokenLengths} = table;
    const start = offset + 1;
    const end = offset + length;
    let expandedLength = 0;
    for (let i = start; i < end; ++i) {
        const b = bytes[i];
        if (b < 0x20) {
            if (b === 0x09 || b === 0x0a || b === 0x0d) {
                ++expandedLength;
            } else {
                const tokenLen = tokenLengths[b];
                if (tokenLen === 0) { return null; }
                expandedLength += tokenLen;
            }
        } else {
            ++expandedLength;
        }
    }
    const expanded = new Uint8Array(expandedLength);
    let outPos = 0;
    let runStart = start;
    for (let i = start; i < end; ++i) {
        const b = bytes[i];
        if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
            if (i > runStart) {
                expanded.set(bytes.subarray(runStart, i), outPos);
                outPos += i - runStart;
            }
            const token = /** @type {Uint8Array} */ (tokenBytes[b]);
            expanded.set(token, outPos);
            outPos += token.byteLength;
            runStart = i + 1;
        }
    }
    if (end > runStart) {
        expanded.set(bytes.subarray(runStart, end), outPos);
    }
    return textDecoder.decode(expanded);
}

/**
 * @param {Uint8Array} bytes
 * @param {TextDecoder} textDecoder
 * @returns {{rules: string, definitionTags: string, termTags: string, glossaryJson: string}|null}
 */
export function decodeRawTermContentTokenBinary(bytes, textDecoder) {
    const header = decodeRawTermContentTokenHeader(bytes, textDecoder);
    if (header === null) {
        return null;
    }
    const glossaryJson = decodeRawTermContentTokenGlossaryJson(
        bytes,
        header.glossaryJsonOffset,
        header.glossaryJsonLength,
        textDecoder,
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
function decodeRawTermBytes(bytes, textDecoder) {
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
