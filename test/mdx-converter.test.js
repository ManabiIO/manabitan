/*
 * Copyright (C) 2026  Yomitan Authors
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

import JSZip from 'jszip';
import {afterEach, describe, expect, test, vi} from 'vitest';
import {DisplayContentManager} from '../ext/js/display/display-content-manager.js';
import {StructuredContentGenerator} from '../ext/js/display/structured-content-generator.js';
import {Display} from '../ext/js/display/display.js';
import {setupDomTest} from './fixtures/dom-test.js';

/**
 * @typedef {{header: {Title?: string, Description?: string}, entries: Array<{keyText: string, definition: string}>}} MockMdxDictionary
 */

/**
 * @typedef {Array<{keyText: string, value: Uint8Array}>} MockMddDictionary
 */

/** @type {{mdxFactory: (fileName: string) => MockMdxDictionary, mddFactory: (fileName: string) => MockMddDictionary, onFetchDefinition: (fileName: string, keyText: string) => void, onLookupRecord: (fileName: string, keyText: string) => void}} */
const mockState = {
    /**
     * @param {string} fileName
     * @returns {{
     *   header: {Title?: string, Description?: string},
     *   entries: Array<{keyText: string, definition: string}>
     * }}
     */
    mdxFactory(fileName) {
        return {
            header: {
                Title: fileName.replace(/\.mdx$/u, ''),
                Description: '',
            },
            entries: [],
        };
    },
    /**
     * @param {string} _fileName
     * @returns {Array<{keyText: string, value: Uint8Array}>}
     */
    mddFactory(_fileName) {
        return [];
    },
    onFetchDefinition(_fileName, _keyText) {},
    onLookupRecord(_fileName, _keyText) {},
};

vi.mock('../ext/js/dictionary/mdx/vendor/js-mdict/mdx.js', () => ({
    MDX: class {
        /**
         * @param {string} fileName
         */
        constructor(fileName) {
            this._fileName = fileName;
            const {header, entries} = mockState.mdxFactory(fileName);
            this.header = header;
            this.keywordList = entries.map(({keyText}) => ({keyText}));
            this._definitions = new Map(entries.map(({keyText, definition}) => [keyText, definition]));
        }

        /**
         * @param {{keyText: string}} item
         * @returns {{definition: string}}
         */
        fetch_definition(item) {
            mockState.onFetchDefinition(this._fileName, item.keyText);
            return {definition: this._definitions.get(item.keyText) ?? ''};
        }

        close() {}
    },
}));

vi.mock('../ext/js/dictionary/mdx/vendor/js-mdict/mdd.js', () => ({
    MDD: class {
        /**
         * @param {string} fileName
         */
        constructor(fileName) {
            this._fileName = fileName;
            const entries = mockState.mddFactory(fileName);
            this.keywordList = entries.map(({keyText}) => ({keyText}));
            this._records = new Map(entries.map(({keyText, value}) => [keyText, value]));
        }

        /**
         * @param {{keyText: string}} item
         * @returns {Uint8Array|null}
         */
        lookupRecordByKeyBlock(item) {
            mockState.onLookupRecord(this._fileName, item.keyText);
            return this._records.get(item.keyText) ?? null;
        }

        close() {}
    },
}));

const {convertMdxToArchive, createMdxImportData} = await import('../ext/js/dictionary/mdx/mdx-converter.js');

afterEach(() => {
    mockState.mdxFactory = /** @type {(fileName: string) => MockMdxDictionary} */ ((fileName) => ({
        header: {
            Title: fileName.replace(/\.mdx$/u, ''),
            Description: '',
        },
        entries: [],
    }));
    mockState.mddFactory = /** @type {(fileName: string) => MockMddDictionary} */ ((_fileName) => []);
    mockState.onFetchDefinition = () => {};
    mockState.onLookupRecord = () => {};
});

/**
 * @param {ArrayBuffer} archiveContent
 * @returns {Promise<JSZip>}
 */
async function loadArchive(archiveContent) {
    return JSZip.loadAsync(Buffer.from(archiveContent));
}

/**
 * @param {JSZip} zip
 * @param {string} path
 * @returns {Promise<unknown>}
 * @throws {Error}
 */
async function readJson(zip, path) {
    const file = zip.file(path);
    if (file === null) {
        throw new Error(`Expected archive file ${path}`);
    }
    return JSON.parse(await file.async('text'));
}

describe('convertMdxToArchive', () => {
    test('converts redirects, metadata, structured content, and MDD assets into a Yomitan archive', async () => {
        /** @type {string[]} */
        const fetchedDefinitions = [];
        mockState.onFetchDefinition = (_fileName, keyText) => {
            fetchedDefinitions.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Mock MDX',
                Description: 'Mock description',
            },
            entries: [
                {
                    keyText: 'Read',
                    definition: '<div class="entry"><style>.accent{background:url("images/read.png")}</style><span class="accent">To look at and understand written language.</span><a href="sound://audio/read.mp3">play</a><img src="images/read.png" alt="read"></div>',
                },
                {
                    keyText: 'read',
                    definition: '@@@LINK=Read',
                },
            ],
        });
        mockState.mddFactory = () => [
            {keyText: 'audio/read.mp3', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'images/read.png', value: Uint8Array.of(4, 5, 6)},
            {keyText: 'styles/extra.css', value: new TextEncoder().encode('.from-mdd{background:url("../images/read.png")}')},
        ];

        const result = await convertMdxToArchive(
            'mock.mdx',
            {enableAudio: true},
            new Uint8Array([1, 2, 3]),
            [{name: 'mock.mdd', bytes: new Uint8Array([9, 9, 9])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const index = /** @type {{title: string, description: string, revision: string}} */ (await readJson(zip, 'index.json'));
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const stylesCss = await zip.file('styles.css')?.async('text');

        expect(result.archiveFileName).toBe('Mock MDX.zip');
        expect(fetchedDefinitions).toStrictEqual(['Read', 'read']);
        expect(index).toMatchObject({
            title: 'Mock MDX',
            description: 'Mock description',
            revision: 'mdx import',
        });
        expect(termBank.map(([expression]) => expression)).toStrictEqual(['Read', 'read']);

        const glossary = /** @type {{type: string, content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
        const rootEntry = /** @type {{content: Array<unknown>}} */ (glossary.content.content[0]);
        expect(glossary.type).toBe('structured-content');
        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'a',
            href: 'media:mdict-media/audio/read.mp3',
        }));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'img',
            path: 'mdict-media/images/read.png',
            alt: 'read',
        }));

        expect(stylesCss).toContain('/* Source: styles/extra.css */');
        expect(stylesCss).toContain('/* Source: Read/inline/1.css */');
        expect(stylesCss).toContain('[data-sc-class~="from-mdd"]');
        expect(stylesCss).toContain('[data-sc-class~="accent"]');
        expect(stylesCss).toContain('url("mdict-media/images/read.png")');
        expect(await zip.file('mdict-media/audio/read.mp3')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(await zip.file('mdict-media/images/read.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(4, 5, 6));
    });

    test('matches link stylesheet relations as tokens instead of substrings', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Link rel tokens',
                Description: '',
            },
            entries: [
                {
                    keyText: 'Links',
                    definition: '<div><link rel="notstylesheet" href="assets/false.bin"><link rel="alternate\tSTYLEsheet" href="assets/true.bin"></div>',
                },
            ],
        });
        mockState.mddFactory = () => [
            {keyText: 'assets/false.bin', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'assets/true.bin', value: Uint8Array.of(4, 5, 6)},
        ];

        const result = await convertMdxToArchive(
            'link-rel-tokens.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'link-rel-tokens.mdd', bytes: new Uint8Array([2])}],
        );
        const zip = await loadArchive(result.archiveContent);

        expect(zip.file('mdict-media/assets/false.bin')).toBeNull();
        expect(await zip.file('mdict-media/assets/true.bin')?.async('uint8array')).toStrictEqual(Uint8Array.of(4, 5, 6));
    });

    test('omits non-finite image dimensions while preserving finite dimensions', async () => {
        const hugeDigits = '9'.repeat(400);
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Image dimensions',
                Description: '',
            },
            entries: [
                {
                    keyText: 'Images',
                    definition: `<div><img src="images/normal.png" width="640" height="480"><img src="images/huge.png" width="${hugeDigits}" height="${hugeDigits}"></div>`,
                },
            ],
        });
        mockState.mddFactory = () => [
            {keyText: 'images/normal.png', value: Uint8Array.of(1)},
            {keyText: 'images/huge.png', value: Uint8Array.of(2)},
        ];

        const result = await convertMdxToArchive(
            'image-dimensions.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'image-dimensions.mdd', bytes: new Uint8Array([2])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<{content: Array<Record<string, unknown>>}>}}} */ (termBank[0][5][0]);
        const images = glossary.content.content[0].content;

        expect(images[0]).toMatchObject({tag: 'img', width: 640, height: 480});
        expect(images[1]).toMatchObject({tag: 'img'});
        expect(images[1]).not.toHaveProperty('width');
        expect(images[1]).not.toHaveProperty('height');
    });

    test('omits invalid table spans while preserving positive finite spans', async () => {
        const hugeDigits = '9'.repeat(400);
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Table spans',
                Description: '',
            },
            entries: [
                {
                    keyText: 'Table',
                    definition: `<table><tbody><tr><td colspan="2" rowspan="3">valid</td><td colspan="0" rowspan="${hugeDigits}">invalid</td></tr></tbody></table>`,
                },
            ],
        });

        const result = await convertMdxToArchive(
            'table-spans.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = await readJson(zip, 'term_bank_1.json');
        const serialized = JSON.stringify(termBank);

        expect(serialized).toContain('"colSpan":2');
        expect(serialized).toContain('"rowSpan":3');
        expect(serialized).not.toContain('"colSpan":0');
        expect(serialized).not.toContain('"rowSpan":null');
    });

    test('records direct MDX preparation subphase timings', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Timing Fixture',
                Description: 'Timing description',
            },
            entries: [
                {
                    keyText: 'Timed',
                    definition: '<div><img src="images/timed.png"></div>',
                },
            ],
        });
        mockState.mddFactory = () => [
            {keyText: 'images/timed.png', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'styles/extra.css', value: new TextEncoder().encode('.timed{background:url("../images/timed.png")}')},
        ];

        const {phaseTimings, files} = await createMdxImportData(
            'timing-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1, 2, 3]),
            [{name: 'timing-fixture.mdd', bytes: new Uint8Array([9, 9, 9])}],
        );

        expect(phaseTimings.map(({phase}) => phase)).toStrictEqual([
            'prepare-mdx:index-mdd',
            'prepare-mdx:convert-entries',
            'prepare-mdx:encode-banks',
            'prepare-mdx:materialize-assets',
        ]);
        expect(files.has('styles.css')).toBe(true);
        expect(files.has('mdict-media/images/timed.png')).toBe(true);
    });

    test('resolves aliases before and after the target and drops unresolved redirects', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Redirect Fixture',
                Description: '',
            },
            entries: [
                {keyText: 'AliasBefore', definition: '@@@LINK=Target'},
                {keyText: 'MissingAlias', definition: '@@@LINK=MissingTarget'},
                {keyText: 'Target', definition: '<div>Resolved target</div>'},
                {keyText: 'AliasAfter', definition: '@@@LINK=Target'},
            ],
        });

        const result = await convertMdxToArchive(
            'redirect-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));

        expect(termBank.map(([expression]) => expression)).toStrictEqual(['Target', 'AliasBefore', 'AliasAfter']);
        expect(termBank[0]?.[5]).toStrictEqual(termBank[1]?.[5]);
        expect(termBank[0]?.[5]).toStrictEqual(termBank[2]?.[5]);
        expect(termBank[0]?.[6]).toBe(termBank[1]?.[6]);
        expect(termBank[0]?.[6]).toBe(termBank[2]?.[6]);
        expect(termBank.some(([expression]) => expression === 'MissingAlias')).toBe(false);
    });

    test('uses the first matching MDD asset and skips unreferenced non-CSS assets', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => {
            lookupKeys.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {
                Title: 'MDD precedence',
                Description: '',
            },
            entries: [
                {keyText: 'Asset', definition: '<div><img src="images/shared.png"></div>'},
            ],
        });
        mockState.mddFactory = (fileName) => {
            if (fileName === 'first.mdd') {
                return [
                    {keyText: 'images/shared.png', value: Uint8Array.of(1, 2, 3)},
                    {keyText: 'unused/ignored.bin', value: Uint8Array.of(9, 9, 9)},
                ];
            }
            return [
                {keyText: 'images/shared.png', value: Uint8Array.of(4, 5, 6)},
            ];
        };

        const result = await convertMdxToArchive(
            'mdd-precedence.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [
                {name: 'first.mdd', bytes: new Uint8Array([1])},
                {name: 'second.mdd', bytes: new Uint8Array([2])},
            ],
        );
        const zip = await loadArchive(result.archiveContent);

        expect(await zip.file('mdict-media/images/shared.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(zip.file('mdict-media/unused/ignored.bin')).toBeNull();
        expect(lookupKeys).toStrictEqual(['images/shared.png']);
    });

    test('retains unambiguous case-insensitive MDD fallback', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'MDD case fallback', Description: ''},
            entries: [{
                keyText: 'Asset',
                definition: '<div><img src="IMAGES/LOGO.PNG"></div>',
            }],
        });
        mockState.mddFactory = () => [
            {keyText: 'images/logo.png', value: Uint8Array.of(7, 8, 9)},
        ];

        const result = await convertMdxToArchive(
            'mdd-case-fallback.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'mdd-case-fallback.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);

        expect(await zip.file('mdict-media/IMAGES/LOGO.PNG')?.async('uint8array')).toStrictEqual(Uint8Array.of(7, 8, 9));
        const assetPhase = result.phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets');
        expect(assetPhase?.details).toMatchObject({missingReferencedAssetCount: 0});
    });

    test('uses exact case but rejects ambiguous case-insensitive MDD fallback', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => {
            lookupKeys.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {Title: 'MDD case ambiguity', Description: ''},
            entries: [{
                keyText: 'Asset',
                definition: [
                    '<div>',
                    '<img src="Images/Logo.PNG">',
                    '<img src="images/logo.png">',
                    '<img src="IMAGES/LOGO.png">',
                    '</div>',
                ].join(''),
            }],
        });
        mockState.mddFactory = () => [
            {keyText: 'Images/Logo.PNG', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'images/logo.png', value: Uint8Array.of(4, 5, 6)},
        ];

        const result = await convertMdxToArchive(
            'mdd-case-ambiguity.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'mdd-case-ambiguity.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const assetPhase = result.phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets');

        expect(await zip.file('mdict-media/Images/Logo.PNG')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(await zip.file('mdict-media/images/logo.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(4, 5, 6));
        expect(zip.file('mdict-media/IMAGES/LOGO.png')).toBeNull();
        expect(lookupKeys).toStrictEqual(['Images/Logo.PNG', 'images/logo.png']);
        expect(assetPhase?.details).toMatchObject({missingReferencedAssetCount: 1});
    });

    test('loads CSS url dependencies from MDD assets lazily', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => {
            lookupKeys.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {
                Title: 'CSS dependency fixture',
                Description: '',
            },
            entries: [
                {keyText: 'Styled', definition: '<div class="styled">Styled</div>'},
            ],
        });
        mockState.mddFactory = () => [
            {keyText: 'styles/extra.css', value: new TextEncoder().encode('.styled{background:url("../images/css-bg.png")}')},
            {keyText: 'images/css-bg.png', value: Uint8Array.of(7, 8, 9)},
        ];

        const result = await convertMdxToArchive(
            'css-dependency.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'css-dependency.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const stylesCss = await zip.file('styles.css')?.async('text');

        expect(stylesCss).toContain('url("mdict-media/images/css-bg.png")');
        expect(await zip.file('mdict-media/styles/extra.css')?.async('text')).toContain('background:url("../images/css-bg.png")');
        expect(await zip.file('mdict-media/images/css-bg.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(7, 8, 9));
        expect(lookupKeys).toStrictEqual(['styles/extra.css', 'images/css-bg.png']);
    });

    test('ignores MDD references in omitted inline CSS declarations', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => { lookupKeys.push(keyText); };
        mockState.mdxFactory = () => ({
            header: {Title: 'Inline CSS asset fixture'},
            entries: [{
                keyText: 'Styled',
                definition: '<div style="background-image:url(images/kept.png);filter:url(images/unused.png);text-decoration:url(images/missing.png)">Styled</div>',
            }],
        });
        mockState.mddFactory = () => [
            {keyText: 'images/kept.png', value: Uint8Array.of(7, 8, 9)},
            {keyText: 'images/unused.png', value: Uint8Array.of(1, 2, 3)},
        ];

        const result = await convertMdxToArchive(
            'inline-css.mdx',
            {},
            Uint8Array.of(1),
            [{name: 'inline-css.mdd', bytes: Uint8Array.of(1)}],
        );
        const zip = await loadArchive(result.archiveContent);
        const terms = await readJson(zip, 'term_bank_1.json');
        const assetPhase = result.phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets');

        expect(JSON.stringify(terms)).toContain('mdict-media/images/kept.png');
        expect(await zip.file('mdict-media/images/kept.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(7, 8, 9));
        expect(zip.file('mdict-media/images/unused.png')).toBeNull();
        expect(lookupKeys).toStrictEqual(['images/kept.png']);
        expect(assetPhase?.details).toMatchObject({missingReferencedAssetCount: 0});
    });

    test('does not navigate, lookup or archive sound resources when dictionary audio is disabled', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => {
            lookupKeys.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {Title: 'Disabled audio fixture', Description: ''},
            entries: [{
                keyText: 'Read',
                definition: '<div><a href="sound://audio/read.mp3">play</a><a href="entry://related">related</a></div>',
            }],
        });
        mockState.mddFactory = () => [
            {keyText: 'audio/read.mp3', value: Uint8Array.of(1, 2, 3)},
        ];

        const result = await convertMdxToArchive(
            'disabled-audio-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'disabled-audio-fixture.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
        const rootEntry = /** @type {{content: Array<unknown>}} */ (glossary.content.content[0]);
        const assetPhase = result.phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets');

        expect(rootEntry.content).toContainEqual(expect.objectContaining({tag: 'a', href: '#'}));
        expect(zip.file('mdict-media/audio/read.mp3')).toBeNull();
        expect(lookupKeys).toStrictEqual([]);
        expect(assetPhase?.details).toMatchObject({
            referencedAssetCount: 0,
            materializedReferencedAssetCount: 0,
            missingReferencedAssetCount: 0,
        });

        const testEnv = await setupDomTest();
        try {
            const {window} = testEnv;
            const display = {setContent: vi.fn()};
            const manager = new DisplayContentManager(/** @type {import('../ext/js/display/display.js').Display} */ (/** @type {unknown} */ (display)));
            const generator = new StructuredContentGenerator(manager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
            const content = /** @type {import('structured-content').Content} */ (/** @type {unknown} */ (glossary.content));
            const node = generator.createStructuredContent(content, 'Disabled audio fixture');
            window.document.body.appendChild(node);
            const link = /** @type {HTMLAnchorElement} */ (node.querySelector('.gloss-link'));
            link.dispatchEvent(new window.MouseEvent('click', {bubbles: true, cancelable: true}));
            expect(display.setContent).not.toHaveBeenCalled();
            expect(link.hasAttribute('href')).toBe(false);
            expect(link.querySelector('.gloss-link-external-icon')).toBeNull();
            expect(link.textContent).toBe('play');
            const related = /** @type {HTMLAnchorElement} */ (node.querySelectorAll('.gloss-link')[1]);
            related.dispatchEvent(new window.MouseEvent('click', {bubbles: true, cancelable: true}));
            expect(display.setContent).toHaveBeenCalledWith(expect.objectContaining({historyMode: 'new', params: {query: 'related', wildcards: 'off'}}));
        } finally {
            await testEnv.teardown(global);
        }
    });

    test('does not include audio-element resources when audio is disabled and preserves fallback and video content', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => {
            lookupKeys.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {Title: 'Disabled audio elements', Description: ''},
            entries: [{
                keyText: 'Read',
                definition: '<div><audio src="audio/read.mp3">audio fallback</audio><audio src="sound://audio/read.wav">sound fallback</audio><video src="video/read.mp4">video fallback</video></div>',
            }],
        });
        mockState.mddFactory = () => [
            {keyText: 'audio/read.mp3', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'audio/read.wav', value: Uint8Array.of(4, 5, 6)},
            {keyText: 'video/read.mp4', value: Uint8Array.of(7, 8, 9)},
        ];

        const result = await convertMdxToArchive(
            'disabled-audio-elements.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'disabled-audio-elements.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<Record<string, unknown>>}}} */ (termBank[0][5][0]);
        const rootEntry = glossary.content.content[0];
        const assetPhase = result.phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets');

        expect(rootEntry.content).toStrictEqual([
            expect.objectContaining({tag: 'a', href: '#', content: ['audio fallback']}),
            expect.objectContaining({tag: 'a', href: '#', content: ['sound fallback']}),
            expect.objectContaining({tag: 'a', href: 'media:mdict-media/video/read.mp4', content: ['video fallback']}),
        ]);
        expect(zip.file('mdict-media/audio/read.mp3')).toBeNull();
        expect(zip.file('mdict-media/audio/read.wav')).toBeNull();
        expect(await zip.file('mdict-media/video/read.mp4')?.async('uint8array')).toStrictEqual(Uint8Array.of(7, 8, 9));
        expect(lookupKeys).toStrictEqual(['video/read.mp4']);
        expect(assetPhase?.details).toMatchObject({
            referencedAssetCount: 1,
            materializedReferencedAssetCount: 1,
            missingReferencedAssetCount: 0,
        });
    });

    test('preserves source tag identity without requiring a class or ID', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'Bare tags', Description: ''},
            entries: [{
                keyText: 'Styled',
                definition: '<p>paragraph <em>emphasis</em><span id="hero">ID only</span><img src="icon.png"></p>',
            }],
        });
        mockState.mddFactory = () => [{keyText: 'icon.png', value: Uint8Array.of(1)}];
        const result = await convertMdxToArchive(
            'bare-tags.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'bare-tags.mdd', bytes: Uint8Array.of(1)}],
        );
        const zip = await loadArchive(result.archiveContent);
        const terms = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<unknown>}}} */ (terms[0][5][0]);
        expect(glossary.content.content).toStrictEqual([expect.objectContaining({
            tag: 'div',
            data: {tag: 'p'},
            content: [
                'paragraph ',
                expect.objectContaining({tag: 'span', data: {tag: 'em'}, content: ['emphasis']}),
                expect.objectContaining({tag: 'span', data: {tag: 'span', id: 'hero'}, content: ['ID only']}),
                {tag: 'img', path: 'mdict-media/icon.png', data: {tag: 'img'}},
            ],
        })]);
    });

    test('rewrites MDX CSS selectors for structured-content attributes', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'CSS selector fixture', Description: ''},
            entries: [{keyText: 'Styled', definition: '<div class="entry" id="hero"><span class="jump">Styled</span></div>'}],
        });
        mockState.mddFactory = () => [{
            keyText: 'styles/theme.css',
            value: new TextEncoder().encode([
                ':root, body, div.entry #hero .jump { color: red; }',
                '@media screen { table.tbl td.cell, img.icon { color: blue; } }',
                '@font-face { font-family: Example; src: url("font.woff2"); }',
            ].join('\n')),
        }];

        const result = await convertMdxToArchive(
            'css-selector-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'css-selector-fixture.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const stylesCss = await zip.file('styles.css')?.async('text');

        expect(stylesCss).toContain('[data-sc-class~="mdict-yomitan-content"]');
        expect(stylesCss).toContain('[data-sc-tag="div"][data-sc-class~="entry"] [data-sc-id="hero"] [data-sc-class~="jump"]');
        expect(stylesCss).toContain('@media screen');
        expect(stylesCss).toContain('@font-face');
        expect(stylesCss).not.toContain('.entry');
        expect(stylesCss).not.toContain('#hero');
    });

    test('rewrites escaped CSS class and ID selectors to structured-content attributes', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'Escaped CSS selector fixture', Description: ''},
            entries: [{
                keyText: 'Styled',
                definition: '<div class="entry:jp 123 comma,name" id="hero.dot"><span class="jump+plus">Styled</span></div>',
            }],
        });
        mockState.mddFactory = () => [{
            keyText: 'styles/theme.css',
            value: new TextEncoder().encode([
                String.raw`.entry\:jp#hero\.dot .jump\+plus { color: red; }`,
                String.raw`.\31 23 { font-weight: bold; }`,
                String.raw`.comma\,name { text-decoration: underline; }`,
            ].join('\n')),
        }];

        const result = await convertMdxToArchive(
            'escaped-css-selector-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'escaped-css-selector-fixture.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const stylesCss = await zip.file('styles.css')?.async('text');

        expect(stylesCss).toContain(
            '[data-sc-class~="entry:jp"][data-sc-id="hero.dot"] [data-sc-class~="jump+plus"]',
        );
        expect(stylesCss).toContain('[data-sc-class~="123"]');
        expect(stylesCss).toContain('[data-sc-class~="comma,name"]');
        expect(stylesCss).not.toContain(String.raw`.entry\:jp`);
        expect(stylesCss).not.toContain(String.raw`#hero\.dot`);
        expect(stylesCss).not.toContain(String.raw`.jump\+plus`);
        expect(stylesCss).not.toContain(String.raw`.comma\,name`);
    });

    test('honors an MDD stylesheet @charset instead of accepting lossy UTF-8', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'Stylesheet charset fixture', Description: ''},
            entries: [{keyText: 'Styled', definition: '<div class="日本">Styled</div>'}],
        });
        const prefix = new TextEncoder().encode('@charset "Shift_JIS";\n.');
        const suffix = new TextEncoder().encode(' { color: red; }');
        const stylesheet = Uint8Array.from([
            ...prefix,
            0x93,
            0xfa,
            0x96,
            0x7b,
            ...suffix,
        ]);
        mockState.mddFactory = () => [{keyText: 'styles/theme.css', value: stylesheet}];

        const result = await convertMdxToArchive(
            'stylesheet-charset-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'stylesheet-charset-fixture.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const stylesCss = await zip.file('styles.css')?.async('text');

        expect(stylesCss).toContain('[data-sc-class~="日本"]');
        expect(stylesCss).not.toContain('@charset');
        expect(stylesCss).not.toContain('\ufffd');
    });

    test('strips URL query and hash fragments before resolving MDD assets', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => {
            lookupKeys.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Fragmented asset fixture',
                Description: '',
            },
            entries: [
                {
                    keyText: 'Fragmented',
                    definition: '<div><style>.bg{background:url("Images/BG.PNG?cache=1")}</style><img src="Images/BG.PNG#preview"><a href="sound://Audio/Read.MP3?download=1">audio</a></div>',
                },
            ],
        });
        mockState.mddFactory = () => [
            {keyText: 'images/bg.png', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'audio/read.mp3', value: Uint8Array.of(4, 5, 6)},
        ];

        const result = await convertMdxToArchive(
            'fragmented-assets.mdx',
            {enableAudio: true},
            new Uint8Array([1]),
            [{name: 'fragmented-assets.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const stylesCss = await zip.file('styles.css')?.async('text');
        const glossary = /** @type {{content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
        const rootEntry = /** @type {{content: Array<unknown>}} */ (glossary.content.content[0]);

        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'img',
            path: 'mdict-media/Images/BG.PNG',
        }));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'a',
            href: 'media:mdict-media/Audio/Read.MP3',
        }));
        expect(stylesCss).toContain('url("mdict-media/Images/BG.PNG")');
        expect(await zip.file('mdict-media/Images/BG.PNG')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(await zip.file('mdict-media/Audio/Read.MP3')?.async('uint8array')).toStrictEqual(Uint8Array.of(4, 5, 6));
        expect(lookupKeys).toStrictEqual(['images/bg.png', 'audio/read.mp3']);
    });

    test('decodes percent-encoded asset path segments without corrupting malformed escapes', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => {
            lookupKeys.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Encoded asset fixture',
                Description: '',
            },
            entries: [
                {
                    keyText: 'Encoded',
                    definition: '<div><img src="images/space%20name.png"><img src="images/bad%ZZname.png"></div>',
                },
            ],
        });
        mockState.mddFactory = () => [
            {keyText: 'images/space name.png', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'images/bad%ZZname.png', value: Uint8Array.of(4, 5, 6)},
        ];

        const result = await convertMdxToArchive(
            'encoded-assets.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'encoded-assets.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
        const rootEntry = /** @type {{content: Array<unknown>}} */ (glossary.content.content[0]);

        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'img',
            path: 'mdict-media/images/space name.png',
        }));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'img',
            path: 'mdict-media/images/bad%ZZname.png',
        }));
        expect(await zip.file('mdict-media/images/space name.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(await zip.file('mdict-media/images/bad%ZZname.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(4, 5, 6));
        expect(lookupKeys).toStrictEqual(['images/space name.png', 'images/bad%ZZname.png']);
    });

    test('preserves percent-encoded separators as MDD asset key data', async () => {
        /** @type {string[]} */
        const lookupKeys = [];
        mockState.onLookupRecord = (_fileName, keyText) => {
            lookupKeys.push(keyText);
        };
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Encoded separator asset fixture',
                Description: '',
            },
            entries: [{
                keyText: 'Encoded separators',
                definition: '<div><img src="images%2Fslash.png"><img src="images%5Cbackslash.png"></div>',
            }],
        });
        mockState.mddFactory = () => [
            {keyText: 'images%2Fslash.png', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'images/slash.png', value: Uint8Array.of(9, 9, 9)},
            {keyText: 'images%5Cbackslash.png', value: Uint8Array.of(4, 5, 6)},
            {keyText: 'images/backslash.png', value: Uint8Array.of(8, 8, 8)},
        ];

        const result = await convertMdxToArchive(
            'encoded-separators.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'encoded-separators.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
        const rootEntry = /** @type {{content: Array<unknown>}} */ (glossary.content.content[0]);

        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'img',
            path: 'mdict-media/images%2Fslash.png',
        }));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'img',
            path: 'mdict-media/images%5Cbackslash.png',
        }));
        expect(await zip.file('mdict-media/images%2Fslash.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(await zip.file('mdict-media/images%5Cbackslash.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(4, 5, 6));
        expect(zip.file('mdict-media/images/slash.png')).toBeNull();
        expect(zip.file('mdict-media/images/backslash.png')).toBeNull();
        expect(lookupKeys).toStrictEqual(['images%2Fslash.png', 'images%5Cbackslash.png']);
    });

    test('preserves binary data URL bytes and resolves root and prefixed CSS paths', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Binary asset fixture',
                Description: '',
            },
            entries: [{
                keyText: 'Embedded',
                definition: '<div><img src="data:application/octet-stream,%00%FF%80"></div>',
            }],
        });
        mockState.mddFactory = () => [
            {keyText: 'styles/theme.css', value: new TextEncoder().encode('.theme{background:url("/images/root.bin")} .prefixed{background:url("mdict-media/images/prefixed.bin")}')},
            {keyText: 'images/root.bin', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'images/prefixed.bin', value: Uint8Array.of(4, 5, 6)},
        ];

        const result = await convertMdxToArchive(
            'binary-assets.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'binary-assets.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const stylesCss = await zip.file('styles.css')?.async('text');
        const embeddedPath = Object.keys(zip.files).find((path) => path.startsWith('mdict-media/embedded/application/'));

        expect(stylesCss).toContain('url("mdict-media/images/root.bin")');
        expect(stylesCss).toContain('url("mdict-media/images/prefixed.bin")');
        expect(await zip.file('mdict-media/images/root.bin')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(await zip.file('mdict-media/images/prefixed.bin')?.async('uint8array')).toStrictEqual(Uint8Array.of(4, 5, 6));
        expect(embeddedPath).toBeDefined();
        if (typeof embeddedPath !== 'string') { throw new Error('Expected embedded asset path'); }
        expect(await zip.file(embeddedPath)?.async('uint8array')).toStrictEqual(Uint8Array.of(0, 255, 128));
    });

    test.each(['embedded/image/000001.png', 'EMBEDDED/IMAGE/000001.PNG'])(
        'keeps embedded data URL bytes distinct from the MDD resource %s',
        async (sourceKey) => {
            mockState.mdxFactory = () => ({
                header: {Title: 'Embedded resource collision'},
                entries: [{
                    keyText: 'Images',
                    definition: '<div><img src="data:image/png;base64,AQID"><img src="embedded/image/000001.png"><img src="data:image/png;base64,AQID"></div>',
                }],
            });
            mockState.mddFactory = () => [
                {keyText: sourceKey, value: Uint8Array.of(4, 5, 6)},
                {keyText: 'embedded/image/000002.png', value: Uint8Array.of(7, 8, 9)},
            ];

            const result = await convertMdxToArchive(
                'resource-collision.mdx',
                {},
                Uint8Array.of(1),
                [{name: 'resource-collision.mdd', bytes: Uint8Array.of(2)}],
            );
            const zip = await loadArchive(result.archiveContent);
            const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
            const glossary = /** @type {{content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
            const root = /** @type {{content: Array<{path: string}>}} */ (glossary.content.content[0]);
            const [embedded, external, repeated] = root.content.map(({path}) => path);

            expect(embedded).not.toBe(external);
            expect(embedded).toBe('mdict-media/embedded/image/000003.png');
            expect(repeated).toBe(embedded);
            expect(external).toBe('mdict-media/embedded/image/000001.png');
            expect(await zip.file(embedded)?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
            expect(await zip.file(external)?.async('uint8array')).toStrictEqual(Uint8Array.of(4, 5, 6));
            expect(zip.file('mdict-media/embedded/image/000002.png')).toBeNull();
        },
    );

    test('bounds all-unique embedded data URL caching without dropping assets', async () => {
        const entries = Array.from({length: 65}, (_, index) => ({
            keyText: `Unique ${String(index)}`,
            definition: `<div><a href="data:text/plain,unique-${String(index)}">asset</a></div>`,
        }));
        entries.push(
            {keyText: 'Overflow repeat', definition: '<div><a href="data:text/plain,unique-64">asset</a></div>'},
            {keyText: 'Cached repeat', definition: '<div><a href="data:text/plain,unique-0">asset</a></div>'},
        );
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Bounded data URL cache fixture',
                Description: '',
            },
            entries,
        });

        const result = await convertMdxToArchive(
            'bounded-data-url-cache.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const embeddedPaths = Object.keys(zip.files)
            .filter((path) => path.startsWith('mdict-media/embedded/text/'));

        // 65 unique assets are always emitted. The first 64 are cacheable, so
        // the cached repeat reuses its path while the overflow repeat decodes
        // and emits once more after the entry budget is exhausted.
        expect(embeddedPaths).toHaveLength(66);
    });

    test('does not alias distinct data URLs with the same sampled cache probe', async () => {
        const prefix = 'data:text/plain,';
        const payload1 = 'a'.repeat(120);
        const chars = [...payload1];
        chars[17] = 'b';
        const payload2 = chars.join('');
        const dataUrl1 = `${prefix}${payload1}`;
        const dataUrl2 = `${prefix}${payload2}`;

        mockState.mdxFactory = () => ({
            header: {
                Title: 'Data URL probe collision fixture',
                Description: '',
            },
            entries: [
                {keyText: 'First', definition: `<div><a href="${dataUrl1}">one</a></div>`},
                {keyText: 'Second', definition: `<div><a href="${dataUrl2}">two</a></div>`},
            ],
        });

        const result = await convertMdxToArchive(
            'data-url-probe-collision.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const embeddedPaths = Object.keys(zip.files)
            .filter((path) => path.startsWith('mdict-media/embedded/text/'));

        expect(embeddedPaths).toHaveLength(2);
    });

    test('does not retain oversized embedded data URL cache keys', async () => {
        const dataUrl = `data:image/png;base64,${'A'.repeat(140000)}`;
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Oversized data URL cache fixture',
                Description: '',
            },
            entries: [
                {keyText: 'First', definition: `<div><img src="${dataUrl}"></div>`},
                {keyText: 'Second', definition: `<div><img src="${dataUrl}"></div>`},
            ],
        });

        const result = await convertMdxToArchive(
            'oversized-data-url-cache-key.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const embeddedPaths = Object.keys(zip.files)
            .filter((path) => path.startsWith('mdict-media/embedded/image/'));

        expect(embeddedPaths).toHaveLength(2);
    });

    test('decodes base64 data URLs when the media type is omitted', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Default data URL media type fixture',
                Description: '',
            },
            entries: [{
                keyText: 'Embedded',
                definition: '<div><a href="data:;charset=utf-8;base64,AP%2BA">raw</a></div>',
            }],
        });

        const result = await convertMdxToArchive(
            'default-data-url-media-type.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const embeddedPath = Object.keys(zip.files).find((path) => path.startsWith('mdict-media/embedded/text/'));

        expect(embeddedPath).toBeDefined();
        if (typeof embeddedPath !== 'string') { throw new Error('Expected default text embedded asset path'); }
        expect(await zip.file(embeddedPath)?.async('uint8array')).toStrictEqual(Uint8Array.of(0, 255, 128));
    });

    test('decodes bare default-media-type base64 data URLs', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Bare default data URL media type fixture',
                Description: '',
            },
            entries: [{
                keyText: 'Embedded',
                definition: '<div><a href="data:;base64,AP+A">raw</a></div>',
            }],
        });

        const result = await convertMdxToArchive(
            'bare-default-data-url-media-type.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const embeddedPath = Object.keys(zip.files).find((path) => path.startsWith('mdict-media/embedded/text/'));

        expect(embeddedPath).toBeDefined();
        if (typeof embeddedPath !== 'string') { throw new Error('Expected bare default text embedded asset path'); }
        expect(await zip.file(embeddedPath)?.async('uint8array')).toStrictEqual(Uint8Array.of(0, 255, 128));
    });

    test('keeps malformed data URLs and empty dictionaries non-throwing', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Malformed Fixture',
                Description: '',
            },
            entries: [
                {keyText: 'Malformed', definition: '<div><a href="data:image/png;base64,%%%%">bad</a><img src="data:image/png;base64,%%%%" alt="bad"></div>'},
            ],
        });

        const result = await convertMdxToArchive(
            'malformed-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        expect(termBank.map(([expression]) => expression)).toStrictEqual(['Malformed']);

        mockState.mdxFactory = () => ({
            header: {
                Title: 'Empty Fixture',
                Description: '',
            },
            entries: [],
        });
        const emptyResult = await convertMdxToArchive(
            'empty-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const emptyZip = await loadArchive(emptyResult.archiveContent);
        expect(await readJson(emptyZip, 'term_bank_1.json')).toStrictEqual([]);
    });

    test('skips corrupt MDX entries and optional MDD asset lookup failures without aborting import', async () => {
        mockState.onFetchDefinition = (_fileName, keyText) => {
            if (keyText === 'BadEntry') {
                throw new Error('corrupt definition block');
            }
        };
        mockState.onLookupRecord = (_fileName, keyText) => {
            if (keyText === 'images/broken.png') {
                throw new Error('corrupt asset block');
            }
        };
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Partial Corruption Fixture',
                Description: '',
            },
            entries: [
                {keyText: 'GoodEntry', definition: '<div><img src="images/good.png">ok</div>'},
                {keyText: 'BadEntry', definition: '<div>bad</div>'},
                {keyText: 'MissingAssetEntry', definition: '<div><img src="images/broken.png">kept</div>'},
            ],
        });
        mockState.mddFactory = () => [
            {keyText: 'images/good.png', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'images/broken.png', value: Uint8Array.of(4, 5, 6)},
        ];

        const result = await convertMdxToArchive(
            'partial-corruption.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'partial-corruption.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const convertPhase = result.phaseTimings.find(({phase}) => phase === 'prepare-mdx:convert-entries');
        const assetPhase = result.phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets');

        expect(termBank.map(([expression]) => expression)).toStrictEqual(['GoodEntry', 'MissingAssetEntry']);
        expect(await zip.file('mdict-media/images/good.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(zip.file('mdict-media/images/broken.png')).toBeNull();
        expect(convertPhase?.details).toMatchObject({skippedEntryErrorCount: 1});
        expect(assetPhase?.details).toMatchObject({assetLookupErrorCount: 1});
    });

    test('rejects an all-corrupt non-empty MDX instead of producing an empty installed dictionary', async () => {
        mockState.onFetchDefinition = () => {
            throw new Error('corrupt definition block');
        };
        mockState.mdxFactory = () => ({
            header: {
                Title: 'All Corrupt Fixture',
                Description: '',
            },
            entries: [
                {keyText: 'BrokenOne', definition: '<div>bad</div>'},
                {keyText: 'BrokenTwo', definition: '<div>bad</div>'},
            ],
        });

        await expect(convertMdxToArchive(
            'all-corrupt.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        )).rejects.toThrow('MDX import failed: all 2 non-empty entries were corrupt or unsupported');
    });

    test('rejects non-empty MDX files with no usable target entries', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Redirect Only Fixture',
                Description: '',
            },
            entries: [
                {keyText: 'AliasOne', definition: '@@@LINK=MissingTarget'},
                {keyText: 'AliasTwo', definition: '@@@LINK=MissingTarget'},
            ],
        });

        await expect(convertMdxToArchive(
            'redirect-only.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        )).rejects.toThrow('MDX import failed: no usable non-redirect entries were found');
    });

    test('uses file-name fallback metadata and respects explicit overrides', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Title (No HTML code allowed)',
                Description: '',
            },
            entries: [
                {
                    keyText: 'Fallback',
                    definition: '<a href="sound://audio/fallback.mp3">audio</a>',
                },
            ],
        });

        const fallbackResult = await convertMdxToArchive(
            'fallback-dictionary.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const fallbackZip = await loadArchive(fallbackResult.archiveContent);
        const fallbackIndex = /** @type {{title: string, description: string}} */ (await readJson(fallbackZip, 'index.json'));
        const fallbackBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(fallbackZip, 'term_bank_1.json'));
        const fallbackGlossary = /** @type {{content: {content: Array<unknown>}}} */ (fallbackBank[0][5][0]);

        expect(fallbackResult.archiveFileName).toBe('fallback-dictionary.zip');
        expect(fallbackIndex).toMatchObject({
            title: 'fallback-dictionary',
            description: '',
        });
        expect(fallbackGlossary.content.content).toContainEqual(expect.objectContaining({
            tag: 'a',
            href: '#',
        }));

        const overrideResult = await convertMdxToArchive(
            'fallback-dictionary.mdx',
            {
                titleOverride: 'Override Title',
                descriptionOverride: 'Override Description',
                revision: '2026.03.18',
                enableAudio: false,
            },
            new Uint8Array([1]),
            [],
        );
        const overrideZip = await loadArchive(overrideResult.archiveContent);
        const overrideIndex = /** @type {{title: string, description: string, revision: string}} */ (await readJson(overrideZip, 'index.json'));

        expect(overrideResult.archiveFileName).toBe('Override Title.zip');
        expect(overrideIndex).toMatchObject({
            title: 'Override Title',
            description: 'Override Description',
            revision: '2026.03.18',
        });
    });

    test('blocks vbscript links and asset paths during conversion', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Unsafe Links',
                Description: '',
            },
            entries: [
                {
                    keyText: 'Unsafe',
                    definition: '<div><a href="vbscript:msgbox(1)">bad link</a><img src="vbscript:msgbox(1)" alt="blocked"></div>',
                },
            ],
        });

        const result = await convertMdxToArchive(
            'unsafe-links.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
        const rootEntry = /** @type {{content: Array<unknown>}} */ (glossary.content.content[0]);

        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'a',
            href: '#',
        }));
        expect(rootEntry.content).not.toContainEqual(expect.objectContaining({
            tag: 'img',
            alt: 'blocked',
        }));
    });

    test('encodes internal search links so terms with punctuation stay intact', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Internal link fixture',
                Description: '',
            },
            entries: [
                {
                    keyText: 'Internal',
                    definition: '<div><a href="entry://white space & 漢字">entry</a><a href="bword://rock&roll">bword</a><a href="d:かな?">d</a></div>',
                },
            ],
        });

        const result = await convertMdxToArchive(
            'internal-links.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
        const rootEntry = /** @type {{content: Array<unknown>}} */ (glossary.content.content[0]);

        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'a',
            href: '?query=white%20space%20%26%20%E6%BC%A2%E5%AD%97&wildcards=off',
        }));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'a',
            href: '?query=rock%26roll&wildcards=off',
        }));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({
            tag: 'a',
            href: '?query=%E3%81%8B%E3%81%AA%3F&wildcards=off',
        }));
    });

    test('keeps literal stars in dictionary cross-reference targets', async () => {
        const targets = ['*', '*bher', 'C*', '＊語', '語＊'];
        mockState.mdxFactory = () => ({
            header: {Title: 'Literal cross-reference fixture', Description: ''},
            entries: [{
                keyText: 'Stars',
                definition: `<div>${targets.map((target) => `<a href="entry://${encodeURIComponent(target)}">${target}</a>`).join('')}</div>`,
            }],
        });

        const result = await convertMdxToArchive('literal-links.mdx', {enableAudio: false}, new Uint8Array([1]), []);
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<{content: import('structured-content').LinkElement[]}>}}} */ (termBank[0][5][0]);
        const links = glossary.content.content[0].content;
        expect(links).toHaveLength(targets.length);
        for (const [i, link] of links.entries()) {
            const params = new URLSearchParams(link.href.slice(1));
            const details = Display.prototype._getFindDetails(params.get('query') ?? '', '', params.get('wildcards') !== 'off');
            expect(details).toEqual({source: targets[i], findDetails: {primaryReading: ''}});
        }
        expect(Display.prototype._getFindDetails('*bher', '', true)).toEqual({
            source: 'bher', findDetails: {primaryReading: '', matchType: 'suffix', deinflect: false},
        });
    });

    test('rewrites source tags inside selector-list pseudo-classes', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'Functional selector fixture', Description: ''},
            entries: [{
                keyText: 'Styled',
                definition: '<div class="outer"><b class="accent">Bold</b><i>Italic</i><strong>Strong</strong><em>Em</em></div>',
            }],
        });
        mockState.mddFactory = () => [{
            keyText: 'styles/theme.css',
            value: new TextEncoder().encode([
                '.outer:is(b, i, .accent) { color: red; }',
                ':not(strong) > em { font-style: italic; }',
                '.outer:has(> b) { border-width: 1px; }',
                ':where(html, body) .outer { display: block; }',
                ':rooted .outer { opacity: 0.5; }',
            ].join('\n')),
        }];

        const result = await convertMdxToArchive(
            'functional-selector-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'functional-selector-fixture.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const stylesCss = await zip.file('styles.css')?.async('text');

        expect(stylesCss).toContain(
            '[data-sc-class~="outer"]:is([data-sc-tag="b"], [data-sc-tag="i"], [data-sc-class~="accent"])',
        );
        expect(stylesCss).toContain(':not([data-sc-tag="strong"]) > [data-sc-tag="em"]');
        expect(stylesCss).toContain('[data-sc-class~="outer"]:has(> [data-sc-tag="b"])');
        expect(stylesCss).toContain(
            ':where([data-sc-class~="mdict-yomitan-content"], [data-sc-class~="mdict-yomitan-content"]) [data-sc-class~="outer"]',
        );
        expect(stylesCss).toContain(':rooted [data-sc-class~="outer"]');
        expect(stylesCss).not.toContain('[data-sc-class~="mdict-yomitan-content"]ed');
    });

    test('rewrites only real CSS url() tokens and preserves escaped closing parentheses', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'CSS URL token fixture', Description: ''},
            entries: [{
                keyText: 'Styled',
                definition: '<div class="real literal escaped">Styled</div>',
            }],
        });
        mockState.mddFactory = () => [
            {
                keyText: 'styles/theme.css',
                value: new TextEncoder().encode([
                    '.real { background-image: url("../images/bg.png"); }',
                    '.literal::before { content: "url(../images/string.png)"; }',
                    '/* url(../images/comment.png) */',
                    String.raw`.escaped { background-image: url(../images/a\)b.png); }`,
                ].join('\n')),
            },
            {keyText: 'images/bg.png', value: Uint8Array.of(1, 2, 3)},
            {keyText: 'images/a)b.png', value: Uint8Array.of(4, 5, 6)},
        ];

        const result = await createMdxImportData(
            'css-url-token-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'css-url-token-fixture.mdd', bytes: new Uint8Array([1])}],
        );
        const styles = result.files.get('styles.css');
        if (!(styles instanceof Uint8Array)) { throw new Error('Expected styles.css'); }
        const stylesCss = new TextDecoder().decode(styles);

        expect(stylesCss).toContain('url("mdict-media/images/bg.png")');
        expect(stylesCss).toContain('content: "url(../images/string.png)"');
        expect(stylesCss).toContain('/* url(../images/comment.png) */');
        expect(stylesCss).toContain('url("mdict-media/images/a)b.png")');
        expect(result.files.get('mdict-media/images/bg.png')).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(result.files.get('mdict-media/images/a)b.png')).toStrictEqual(Uint8Array.of(4, 5, 6));
        expect(result.files.has('mdict-media/images/string.png')).toBe(false);
        expect(result.files.has('mdict-media/images/comment.png')).toBe(false);

        const materialize = result.phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets');
        expect(materialize?.details?.missingReferencedAssetCount).toBe(0);
    });

    test('honors and removes an MDD stylesheet @charset declaration', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'CSS charset fixture', Description: ''},
            entries: [{
                keyText: 'Styled',
                definition: '<div class="jp">Styled</div>',
            }],
        });
        const prefix = new TextEncoder().encode('@charset "Shift_JIS";\n.jp::before { content: "');
        const suffix = new TextEncoder().encode('"; }\n');
        const value = new Uint8Array(prefix.length + 4 + suffix.length);
        value.set(prefix);
        value.set(Uint8Array.of(0x93, 0xfa, 0x96, 0x7b), prefix.length);
        value.set(suffix, prefix.length + 4);
        mockState.mddFactory = () => [{
            keyText: 'styles/shift-jis.css',
            // Static Shift_JIS bytes for:
            // @charset "Shift_JIS";\n.jp::before { content: "日本"; }\n
            value,
        }];

        const result = await createMdxImportData(
            'css-charset-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'css-charset-fixture.mdd', bytes: new Uint8Array([1])}],
        );
        const styles = result.files.get('styles.css');
        if (!(styles instanceof Uint8Array)) { throw new Error('Expected styles.css'); }
        const stylesCss = new TextDecoder().decode(styles);

        expect(stylesCss).toContain('content: "日本"');
        expect(stylesCss).not.toContain('@charset');
        expect(stylesCss).not.toContain('\ufffd');
    });

    test('does not reinterpret a stylesheet with an unsupported declared charset', async () => {
        mockState.mdxFactory = () => ({
            header: {Title: 'Unsupported CSS charset fixture', Description: ''},
            entries: [{
                keyText: 'Styled',
                definition: '<div class="jp">Styled</div>',
            }],
        });
        mockState.mddFactory = () => [{
            keyText: 'styles/unsupported.css',
            value: new TextEncoder().encode('@charset "x-mdict-unsupported";\n.jp { color: red; }\n'),
        }];

        const result = await createMdxImportData(
            'unsupported-css-charset-fixture.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'unsupported-css-charset-fixture.mdd', bytes: new Uint8Array([1])}],
        );

        expect(result.files.has('styles.css')).toBe(false);
        expect(result.files.get('mdict-media/styles/unsupported.css')).toBeInstanceOf(Uint8Array);
    });

    test('decodes base64 data URLs when the media type is omitted', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Implicit data URL media type',
                Description: '',
            },
            entries: [{
                keyText: 'Embedded',
                definition: '<div><img src="data:;base64,AP+A"><img src="data:;charset=utf-8;base64,SGk="></div>',
            }],
        });

        const result = await convertMdxToArchive(
            'implicit-data-url-media-type.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const embeddedPaths = Object.keys(zip.files)
            .filter((path) => path.startsWith('mdict-media/embedded/text/'))
            .sort();

        expect(embeddedPaths).toHaveLength(2);
        expect(await zip.file(embeddedPaths[0])?.async('uint8array')).toStrictEqual(Uint8Array.of(0, 255, 128));
        expect(await zip.file(embeddedPaths[1])?.async('uint8array')).toStrictEqual(new TextEncoder().encode('Hi'));
    });

    test('decodes internal-link targets exactly once', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Encoded internal links',
                Description: '',
            },
            entries: [{
                keyText: 'Internal',
                definition: [
                    '<div>',
                    '<a href="entry://literal%2520space">entry</a>',
                    '<a href="bword://slash%252Fterm">bword</a>',
                    '<a href="d:encoded%20space">d</a>',
                    '<a href="x:literal%2525">x</a>',
                    '</div>',
                ].join(''),
            }],
        });

        const result = await convertMdxToArchive(
            'encoded-internal-links.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<unknown>}}} */ (termBank[0][5][0]);
        const rootEntry = /** @type {{content: Array<unknown>}} */ (glossary.content.content[0]);

        expect(rootEntry.content).toContainEqual(expect.objectContaining({tag: 'a', href: '?query=literal%2520space&wildcards=off'}));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({tag: 'a', href: '?query=slash%252Fterm&wildcards=off'}));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({tag: 'a', href: '?query=encoded%20space&wildcards=off'}));
        expect(rootEntry.content).toContainEqual(expect.objectContaining({tag: 'a', href: '?query=literal%2525&wildcards=off'}));
    });

    test('keeps semicolons inside inline CSS values and rewrites URL functions case-insensitively', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Inline style values',
                Description: '',
            },
            entries: [{
                keyText: 'Styled',
                definition: [
                    '<div style="font-family: &quot;A;B&quot;; background-image: url(data:image/png;base64,AA==)">Data</div>',
                    '<div style="background-image: URL(&quot;images/bg.png&quot;); /* note; fake: value */ color: rgb(1, 2, 3)">Asset</div>',
                ].join(''),
            }],
        });
        mockState.mddFactory = () => [
            {keyText: 'images/bg.png', value: Uint8Array.of(1, 2, 3)},
        ];

        const result = await convertMdxToArchive(
            'inline-style-values.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [{name: 'inline-style-values.mdd', bytes: new Uint8Array([1])}],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<{style?: Record<string, unknown>}>}}} */ (termBank[0][5][0]);
        const [dataEntry, assetEntry] = glossary.content.content;

        expect(dataEntry.style).toMatchObject({
            fontFamily: '"A;B"',
            background: 'url(data:image/png;base64,AA==)',
        });
        expect(assetEntry.style).toMatchObject({
            background: 'url("mdict-media/images/bg.png")',
            color: 'rgb(1, 2, 3)',
        });
        expect(await zip.file('mdict-media/images/bg.png')?.async('uint8array')).toStrictEqual(Uint8Array.of(1, 2, 3));
    });

    test('preserves CSS comment markers inside quoted inline-style values', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Quoted inline comment markers',
                Description: '',
            },
            entries: [{
                keyText: 'Styled',
                definition: '<div style="font-family: &quot;A/*literal*/B&quot;; /* remove me */ color: rgb(1, 2, 3)">Value</div>',
            }],
        });

        const result = await convertMdxToArchive(
            'quoted-inline-comments.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<{style?: Record<string, unknown>}>}}} */ (termBank[0][5][0]);
        const [entry] = glossary.content.content;

        expect(entry.style).toMatchObject({
            fontFamily: '"A/*literal*/B"',
            color: 'rgb(1, 2, 3)',
        });
    });

    test('does not split inline CSS declarations at escaped semicolons', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Escaped inline delimiter',
                Description: '',
            },
            entries: [{
                keyText: 'Styled',
                definition: String.raw`<div style="font-family: A\;B; color: rgb(1, 2, 3)">Value</div>`,
            }],
        });

        const result = await convertMdxToArchive(
            'escaped-inline-delimiter.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const termBank = /** @type {Array<[string, string, string, string, number, Array<unknown>, number, string]>} */ (await readJson(zip, 'term_bank_1.json'));
        const glossary = /** @type {{content: {content: Array<{style?: Record<string, unknown>}>}}} */ (termBank[0][5][0]);
        const [entry] = glossary.content.content;

        expect(entry.style).toMatchObject({
            fontFamily: String.raw`A\;B`,
            color: 'rgb(1, 2, 3)',
        });
    });

    test('terminates CSS strings at unescaped newlines and closes EOF quotes in inline styles', async () => {
        mockState.mdxFactory = () => ({
            header: {
                Title: 'Bad CSS String Dict',
                Description: '',
            },
            entries: [{
                keyText: 'BadCss',
                definition: '<style>.a {\n  content: "unterminated;\n}\np { color: red; }</style><p class="a">ok</p>',
            }],
        });

        const result = await convertMdxToArchive(
            'bad-css-string.mdx',
            {enableAudio: false},
            new Uint8Array([1]),
            [],
        );
        const zip = await loadArchive(result.archiveContent);
        const css = await zip.file('styles.css')?.async('string') ?? '';
        // `p { color: red; }` must be migrated and scoped rather than swallowed into `.a`.
        expect(css).not.toMatch(/\np\s*\{\s*color:\s*red;\s*\}/);
        expect(css).toContain('data-sc-class~="a"');
    });
});
