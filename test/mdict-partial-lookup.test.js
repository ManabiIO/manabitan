/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {expect, test} from 'vitest'
import {MDD} from '../ext/js/dictionary/mdx/vendor/js-mdict/mdd.js'
import {MDX} from '../ext/js/dictionary/mdx/vendor/js-mdict/mdx.js'
import {makeMdictFixture} from './util/mdict-binary-fixture.js'

for (const compression of /** @type {const} */ (['raw', 'zlib'])) {
    test(`${compression} partial MDX keys use record order across key and record block boundaries`, () => {
        const {bytes} = makeMdictFixture([
            {key: 'a', value: 'x'},
            {key: 'b', value: 'y'},
            {key: 'c', value: 'z'},
        ], {compression, keysPerBlock: 2, recordBlockSize: 1, recordOffsets: [4, 0, 2]})
        const dictionary = new MDX('partial.mdx', bytes)
        try {
            const [a, b] = dictionary.lookupPartialKeyBlockListByKeyInfoId(0)
            const [c] = dictionary.lookupPartialKeyBlockListByKeyInfoId(1)
            expect(dictionary.fetch_definition(a)).toEqual({keyText: 'a', definition: 'z\0'})
            expect(dictionary.fetch_definition(b)).toEqual({keyText: 'b', definition: 'x\0'})
            expect(dictionary.fetch_definition(c)).toEqual({keyText: 'c', definition: 'y\0'})
        } finally {
            dictionary.close()
        }
    })

    test(`${compression} partial MDD keys preserve shared offsets and the empty final record`, () => {
        const binary = Uint8Array.of(0xff, 0, 0xfe)
        const {bytes} = makeMdictFixture([
            {key: 'a.bin', value: binary},
            {key: 'b.bin', value: new Uint8Array()},
            {key: 'c.bin', value: new Uint8Array()},
        ], {mdd: true, compression, keysPerBlock: 2, recordOffsets: [0, 0, binary.length]})
        const dictionary = new MDD('partial.mdd', bytes)
        try {
            const [a, b] = dictionary.lookupPartialKeyBlockListByKeyInfoId(0)
            const [c] = dictionary.lookupPartialKeyBlockListByKeyInfoId(1)
            expect(dictionary.lookupRecordByKeyBlock(a)).toEqual(binary)
            expect(dictionary.lookupRecordByKeyBlock(b)).toEqual(binary)
            expect(dictionary.lookupRecordByKeyBlock(c)).toEqual(new Uint8Array())
        } finally {
            dictionary.close()
        }
    })
}
