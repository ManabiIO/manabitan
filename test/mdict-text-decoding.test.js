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

for (const encodingLabel of ['UTF16BE', 'UTF_16BE', 'UTF-16-BE', 'UTF16_BE', 'UTF_16_LE', 'UTF16-LE']) {
    test(`${encodingLabel} preserves byte order and code units across split record blocks`, () => {
        const {bytes} = makeMdictFixture([{key: '日本', value: '日本語🗾'}], {
            encoding: 'utf16le',
            encodingLabel,
            textEncoder: (text) => {
                const encoded = Buffer.from(text, 'utf16le')
                return encodingLabel.endsWith('BE') ? encoded.swap16() : encoded
            },
            recordBlockSize: 3,
        })
        const dictionary = new MDX('byte-order.mdx', bytes)
        try {
            expect(dictionary.lookup('日本').definition).toBe('日本語🗾\0')
        } finally {
            dictionary.close()
        }
    })
}

for (const [version, encodingLabel] of [
    ['1.2', 'CP932'],
    ['2.0', 'CP932'],
    ['1.2', 'cp-932'],
    ['2.0', 'Windows-932'],
    ['1.2', 'Windows932'],
    ['2.0', 'Windows31J'],
    ['1.2', 'ShiftJIS'],
]) {
    test(`MDX ${version} ${encodingLabel} preserves Windows Japanese keys and definitions across byte boundaries`, async () => {
        // Independent CP932 bytes for 日本 and the Windows extension ①.
        const {bytes} = makeMdictFixture([{key: '日本', value: '①日本'}], {
            version,
            encodingLabel,
            textEncoder: (text) => Buffer.from(text === '日本' ? '93fa967b' : '874093fa967b', 'hex'),
            recordBlockSize: 1,
        })
        const dictionary = new MDX('windows.mdx', bytes)
        try {
            expect(dictionary.keyInfoList[0]).toMatchObject({firstKey: '日本', lastKey: '日本'})
            expect(dictionary.lookup('日本').definition).toBe('①日本\0')
        } finally {
            dictionary.close()
        }
        const {files} = await createMdxImportData('windows.mdx', {}, bytes, [])
        expect(new TextDecoder().decode(files.get('term_bank_1.json'))).toContain('①日本')
    })
}

test('CP932 still rejects incomplete multibyte keys with valid checksums', () => {
    const {bytes} = makeMdictFixture([{key: 'broken', value: Uint8Array.of(65)}], {
        encodingLabel: 'CP932',
        textEncoder: () => Uint8Array.of(0x93),
    })
    expect(() => new MDX('broken.mdx', bytes)).toThrow(TypeError)
})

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
