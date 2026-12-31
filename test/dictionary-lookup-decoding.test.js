/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {afterEach, describe, expect, test, vi} from 'vitest'
import {DictionaryDatabase} from '../ext/js/dictionary/dictionary-database.js'
import {encodeRawTermContentBinary, encodeRawTermContentSharedGlossaryBinary} from '../ext/js/dictionary/raw-term-content.js'

const encoder = new TextEncoder()
const fields = {rules: 'v5', definitionTags: 'n', termTags: '人気'}
const content = {...fields, glossary: ['意味']}
const glossaryBytes = encoder.encode(JSON.stringify(content.glossary))

afterEach(() => { vi.restoreAllMocks() })

function fixture(/** @type {Uint8Array} */ bytes, format = 'raw') {
    const database = new DictionaryDatabase()
    const mark = vi.spyOn(database._termRecordStore, 'markDictionaryReimportRequired')
    const read = vi.spyOn(database, '_readTermEntryContentBytesDetailed').mockResolvedValue({status: 'ok', bytes})
    const row = {id: 1, dictionary: 'Test', expression: '語', reading: 'ご', entryContentOffset: 10, entryContentLength: bytes.length, entryContentDictName: format}
    const lookup = () => database._deserializeTermRow(row)
    return {database, lookup, mark, read}
}

describe('term lookup decoding and dictionary health', () => {
    test.each(['raw', 'raw-v2', 'raw-v3', 'raw-v4'])('accepts shared WASM slices for %s without quarantining the dictionary', async (format) => {
        const memory = new WebAssembly.Memory({initial: 1, maximum: 1, shared: true})
        const shared = (/** @type {Uint8Array} */ bytes, /** @type {number} */ offset) => {
            const view = new Uint8Array(memory.buffer, offset, bytes.length)
            view.set(bytes)
            return view
        }
        const tags = /** @type {const} */ (['v5', 'n', '人気'])
        let encoded
        if (format === 'raw') {
            encoded = encoder.encode(JSON.stringify(content))
        } else if (format === 'raw-v2') {
            encoded = encodeRawTermContentBinary(...tags, glossaryBytes, encoder)
        } else {
            encoded = encodeRawTermContentSharedGlossaryBinary(...tags, 512, glossaryBytes.length, encoder)
        }
        const entry = shared(encoded, 13)
        const {database, lookup, mark, read} = fixture(entry, format)
        if (format === 'raw-v3') {
            read.mockResolvedValueOnce({status: 'ok', bytes: entry}).mockResolvedValueOnce({status: 'ok', bytes: shared(glossaryBytes, 512)})
        } else if (format === 'raw-v4') {
            database._sharedGlossaryArtifactInflatedByDictionary.set('Test', new Uint8Array(memory.buffer))
            shared(glossaryBytes, 512)
        }
        // Node accepts shared views. Model Chromium's TextDecoder input contract.
        const decoder = database._textDecoder
        const decode = decoder.decode.bind(decoder)
        vi.spyOn(decoder, 'decode').mockImplementation((input, options) => {
            if (ArrayBuffer.isView(input)) {
                if (!(input.buffer instanceof ArrayBuffer)) { throw new TypeError('shared decoder input') }
                expect(input.buffer.byteLength).toBe(input.byteLength)
                expect(input.byteLength).toBeLessThanOrEqual(encoded.length)
            }
            return decode(input, options)
        })
        await expect(lookup()).resolves.toMatchObject(content)
        expect(mark).not.toHaveBeenCalled()
    })

    test('reads a serialized glossary followed by optional fields in the same object', async () => {
        const {lookup, mark} = fixture(encoder.encode(JSON.stringify({...content, extra: ['another field']})))
        await expect(lookup()).resolves.toMatchObject(content)
        expect(mark).not.toHaveBeenCalled()
    })

    test.each(['rules', 'definitionTags', 'termTags'])('rejects malformed escapes in serialized %s instead of caching empty tags', async (key) => {
        const json = JSON.stringify({...content, [key]: 'broken'}).replace('broken', '\\q')
        const {database, lookup, mark} = fixture(encoder.encode(json))
        await expect(lookup()).rejects.toThrow('term content is malformed')
        expect(mark).toHaveBeenCalledOnce()
        expect(database._termEntryContentCache.size).toBe(0)
    })

    test('retries an allocation failure during content decoding without requiring reimport', async () => {
        const {database, lookup, mark} = fixture(encoder.encode(JSON.stringify(content)))
        vi.spyOn(database._textDecoder, 'decode').mockImplementationOnce(() => { throw new RangeError('Array buffer allocation failed') })
        await expect(lookup()).rejects.toThrow('temporarily unavailable')
        expect(mark).not.toHaveBeenCalled()
        expect(database._termEntryContentCache.size).toBe(0)
        await expect(lookup()).resolves.toMatchObject(content)
    })

    test('accounts for glossary size after normalizing native image dimensions', async () => {
        const glossary = [{type: 'image', path: 'image.png', width: 20}, '語'.repeat(4096)]
        const json = JSON.stringify(glossary)
        const {database, lookup} = fixture(encoder.encode('MBR6""\0""\0""\0' + json), 'raw-v6')
        const entry = await lookup()
        expect(entry.glossary[0]).toMatchObject({preferredWidth: 20, width: 0})
        const cache = /** @type {import('../ext/js/core/weighted-lru-map.js').WeightedLruMap} */ (database._termEntryContentCache)
        expect(cache.weight).toBeGreaterThanOrEqual(json.length * 4)
    })
})
