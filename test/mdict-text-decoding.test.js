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
import {makeMdictFixture} from './util/mdict-binary-fixture.js'

// Use the writer to include the malformed text in all checksums. A checksum
// failure would mask whether the decoder itself rejects the offending field.
for (const version of ['1.2', '2.0']) {
    test(`MDX v${version} rejects a malformed interior key even with valid index boundaries`, () => {
        const {bytes} = makeMdictFixture([
            {key: 'a', value: 'one'},
            {key: 'b', value: 'two'},
            {key: 'c', value: 'three'},
        ], {
            version,
            keysPerBlock: 3,
            textEncoder: (text) => (text === 'b' ? Uint8Array.of(0xff) : new TextEncoder().encode(text)),
        })
        expect(() => new MDX('invalid.mdx', bytes)).toThrow(TypeError)
    })

    test(`MDD v${version} rejects an unpaired UTF-16 surrogate in a resource path`, () => {
        const {bytes} = makeMdictFixture([
            {key: `${String.fromCharCode(0xd800)}.png`, value: Uint8Array.of(0xff)},
            {key: '\ufffd.png', value: Uint8Array.of(0xfe)},
        ], {mdd: true, version})
        expect(() => new MDD('invalid.mdd', bytes)).toThrow(TypeError)
    })
}

test('MDict rejects malformed UTF-16 header text before interpreting attributes', () => {
    const {bytes} = makeMdictFixture([], {title: String.fromCharCode(0xd800)})
    expect(() => new MDX('invalid.mdx', bytes)).toThrow(TypeError)
})

for (const encodingLabel of ['UTF16BE', 'UTF_16BE']) {
    test(`${encodingLabel} preserves big-endian code units across split record blocks`, () => {
        const {bytes} = makeMdictFixture([{key: '日本', value: '日本語🗾'}], {
            encoding: 'utf16le',
            encodingLabel,
            textEncoder: (text) => Buffer.from(text, 'utf16le').swap16(),
            recordBlockSize: 3,
        })
        const dictionary = new MDX('big-endian.mdx', bytes)
        try {
            expect(dictionary.lookup('日本').definition).toBe('日本語🗾\0')
        } finally {
            dictionary.close()
        }
    })
}

for (const encoding of /** @type {const} */ (['utf8', 'utf16le'])) {
    const invalid = encoding === 'utf8' ? Uint8Array.of(0xc3) : Uint8Array.of(0, 0xd8)
    test(`${encoding} conversion counts malformed records and retains intentionally encoded U+FFFD`, async () => {
        const {bytes} = makeMdictFixture([
            {key: 'bad', value: invalid},
            {key: 'good', value: 'valid \ufffd 日本語'},
        ], {encoding, recordBlockSize: 3})
        const {phaseTimings, files} = await createMdxImportData('mixed.mdx', {}, bytes, [])
        const conversion = phaseTimings.find(({phase}) => phase === 'prepare-mdx:convert-entries')
        expect(conversion?.details).toMatchObject({skippedEntryErrorCount: 1, convertedEntryCount: 1})
        const bank = new TextDecoder().decode(files.get('term_bank_1.json'))
        expect(bank).toContain('valid \ufffd 日本語')
        expect(bank).not.toContain('"bad"')
    })

    test(`${encoding} conversion rejects a dictionary with no decodable definitions`, async () => {
        const {bytes} = makeMdictFixture([{key: 'bad', value: invalid}], {encoding})
        await expect(createMdxImportData('bad.mdx', {}, bytes, [])).rejects.toThrow(/all 1 non-empty entry/u)
    })
}
