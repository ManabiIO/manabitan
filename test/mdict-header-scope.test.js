/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {Buffer} from 'node:buffer'
import {expect, test} from 'vitest'
import {MDD} from '../ext/js/dictionary/mdx/vendor/js-mdict/mdd.js'
import {MDX} from '../ext/js/dictionary/mdx/vendor/js-mdict/mdx.js'
import common from '../ext/js/dictionary/mdx/vendor/js-mdict/utils.js'
import {makeMdictFixture} from './util/mdict-binary-fixture.js'

/**
 * Keep the numeric tables and payloads unchanged and checksum the new header.
 * @param {Uint8Array} bytes
 * @param {string} xml
 * @returns {Uint8Array}
 */
function replaceHeader(bytes, xml) {
    const oldSize = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0)
    const header = Buffer.from(`${xml}\0`, 'utf16le')
    const size = Buffer.alloc(4)
    size.writeUInt32BE(header.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32LE(common.adler32(header))
    return Buffer.concat([size, header, checksum, bytes.subarray(oldSize + 8)])
}

for (const version of ['1.2', '2.0']) {
    test(`MDX ${version} ignores apparent encoding attributes inside extension values and trailing comments`, () => {
        const {bytes} = makeMdictFixture([{key: '日本', value: 'にほん'}], {version, recordBlockSize: 3})
        const xml = `<Dictionary GeneratedByEngineVersion="${version}" Encoding="UTF-8"
            注記='example Encoding="UTF-16"' Description="a > b" Title="日本語"/>
            <!-- Title="unrelated" Encoding="windows-1252" -->`
        const dictionary = new MDX('header.mdx', replaceHeader(bytes, xml))
        try {
            expect(dictionary.header).toMatchObject({Title: '日本語', Description: 'a > b', Encoding: 'UTF-8'})
            expect(dictionary.lookup('日本').definition).toBe('にほん\0')
        } finally {
            dictionary.close()
        }
    })

    test(`MDD ${version} ignores commented and processing-instruction encryption flags`, () => {
        const value = Uint8Array.of(0, 255, 128, 17, 9)
        const {bytes} = makeMdictFixture([{key: '猫.png', value}], {version, mdd: true, recordBlockSize: 2})
        const xml = `<?xml version="1.0"?><?example Encrypted="1"?>
            <!DOCTYPE Library_Data>
            <!-- <Library_Data Encrypted="3"/> -->
            <Library_Data GeneratedByEngineVersion="${version}"/>`
        const dictionary = new MDD('header.mdd', replaceHeader(bytes, xml))
        try {
            expect(dictionary.keywordList).toMatchObject([{keyText: '猫.png'}])
            expect(dictionary.lookupRecordByKeyBlock(dictionary.keywordList[0])).toEqual(value)
        } finally {
            dictionary.close()
        }
    })
}

test('internal declarations and comments do not end the doctype or control the MDX header', () => {
    const {bytes} = makeMdictFixture([{key: '猫', value: 'cat'}])
    const xml = `<!DOCTYPE Dictionary [
        <!ELEMENT Dictionary EMPTY>
        <!-- ]> <Dictionary Encrypted="1" /> -->
        <!ATTLIST Dictionary Encoding CDATA #IMPLIED>
    ]><Dictionary GeneratedByEngineVersion="2.0" Encoding="UTF-8"/>`
    const dictionary = new MDX('declarations.mdx', replaceHeader(bytes, xml))
    try {
        expect(dictionary.lookup('猫').definition).toBe('cat\0')
    } finally {
        dictionary.close()
    }
})

test('an unclosed prolog comment cannot supply a usable dictionary header', () => {
    const {bytes} = makeMdictFixture([{key: '猫', value: 'cat'}])
    const xml = '<!-- <Dictionary GeneratedByEngineVersion="2.0" Encoding="UTF-8"/>'
    expect(() => new MDX('broken.mdx', replaceHeader(bytes, xml))).toThrow(/unterminated mdict header prolog/iu)
})
