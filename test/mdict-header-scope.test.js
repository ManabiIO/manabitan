/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {Buffer} from 'node:buffer'
import {expect, test} from 'vitest'
import {createMdxImportData} from '../ext/js/dictionary/mdx/mdx-converter.js'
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

for (const flag of [' Yes ', ' TrUe ', '1']) {
    test(`MDX lookup and redirect matching honor XML key flags "${flag}"`, async () => {
        const fixture = makeMdictFixture([
            {key: 'Foo-Bar', value: 'definition'},
            {key: 'Alias', value: '@@@LINK=FooBar'},
            {key: 'WrongCase', value: '@@@LINK=foo-bar'},
        ], {keysPerBlock: 1})
        const bytes = replaceHeader(fixture.bytes, `<Dictionary GeneratedByEngineVersion="2.0" KeyCaseSensitive="${flag}" StripKey="${flag}"/>`)
        const dictionary = new MDX('flags.mdx', bytes)
        try {
            expect(dictionary.lookup('FooBar').definition).toBe('definition\0')
            expect(dictionary.lookup('foo-bar').definition).toBeNull()
            expect(dictionary.prefix('FooB')).toMatchObject([{keyText: 'Foo-Bar'}])
        } finally {
            dictionary.close()
        }
        const {files} = await createMdxImportData('flags.mdx', {}, bytes, [])
        const rows = /** @type {string[][]} */ (JSON.parse(new TextDecoder().decode(files.get('term_bank_1.json'))))
        expect(rows.map(([term]) => term).sort()).toEqual(['Alias', 'Foo-Bar'])
    })
}

for (const [stripKey, isStripKey] of /** @type {const} */ ([['No', undefined], ['Yes', false]])) {
    test(`MDD preserves path identity with StripKey=${stripKey} and override=${String(isStripKey)}`, () => {
        const {bytes} = makeMdictFixture([
            {key: '\\red bird.png', value: Uint8Array.of(1)},
            {key: '\\redbird.png', value: Uint8Array.of(2)},
            {key: '\\icon_2.png', value: Uint8Array.of(3)},
        ], {mdd: true, stripKey, keyCaseSensitive: 'No', keysPerBlock: 1})
        const dictionary = new MDD('paths.mdd', bytes, {isStripKey})
        try {
            expect(dictionary.locate('\\REDBIRD.PNG').definition).toBe('Ag==')
            expect(dictionary.locate('\\RED BIRD.PNG').definition).toBe('AQ==')
            expect(dictionary.locate('\\icon!2.png').definition).toBeNull()
            expect(dictionary.locate('\\icon_2.png').definition).toBe('Aw==')
        } finally {
            dictionary.close()
        }
    })
}

test('explicitly enabled MDD stripping still resolves equivalent paths', () => {
    const {bytes} = makeMdictFixture([{key: '\\red bird.png', value: Uint8Array.of(1)}], {mdd: true, stripKey: 'No'})
    const dictionary = new MDD('paths.mdd', bytes, {isStripKey: true})
    try {
        expect(dictionary.locate('\\redbird.png').definition).toBe('AQ==')
    } finally {
        dictionary.close()
    }
})

test('StripKey cannot turn absent punctuation into a different definition or a wildcard prefix', () => {
    const {bytes} = makeMdictFixture([
        {key: '-', value: 'hyphen'},
        {key: '.', value: 'period'},
        {key: '-able', value: 'suffix'},
        {key: 'able', value: 'adjective'},
    ], {stripKey: 'Yes', keysPerBlock: 1})
    const dictionary = new MDX('punctuation.mdx', bytes)
    try {
        expect(dictionary.lookup('-').definition).toBe('hyphen\0')
        expect(dictionary.lookup('.').definition).toBe('period\0')
        expect(dictionary.lookup('!').definition).toBeNull()
        expect(dictionary.lookup('').definition).toBeNull()
        expect(dictionary.prefix('!')).toEqual([])
        expect(dictionary.prefix('-')).toMatchObject([{keyText: '-'}, {keyText: '-able'}])
        expect(dictionary.prefix('')).toHaveLength(4)
    } finally {
        dictionary.close()
    }
})
