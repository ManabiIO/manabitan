/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
import {expect, test} from 'vitest';
import {DictionaryImporter} from '../ext/js/dictionary/dictionary-importer.js';
import {createMdxImportData} from '../ext/js/dictionary/mdx/mdx-converter.js';
import {getMdictMediaPathsFromCss} from '../ext/js/display/dictionary-css-media-resolver.js';
import {DictionaryImporterMediaLoader} from './mocks/dictionary-importer-media-loader.js';
import {makeFixturePng, makeMdictFixture} from './util/mdict-binary-fixture.js';

/**
 * @param {Map<string, Uint8Array>} files
 * @returns {import('dictionary-data').TermV3Array}
 */
function readRows(files) {
    return JSON.parse(new TextDecoder().decode(files.get('term_bank_1.json')));
}

test('text records and aliases retain an initial newline, CRLF, and literal HTML', async () => {
    const value = '\n<b>literal &amp; text</b>\r\n日本\rfinal  ';
    const mdx = makeMdictFixture([
        {key: 'word', value},
        {key: 'alias', value: '@@@LINK=word'},
    ], {format: 'Text', encoding: 'utf16le', recordBlockSize: 7});
    const {files} = await createMdxImportData('text.mdx', {}, mdx.bytes, []);
    const rows = readRows(files);
    expect(rows.map(([term]) => term)).toEqual(['word', 'alias']);
    for (const row of rows) {
        expect(row[5][0]).toMatchObject({
            content: {content: [{tag: 'div', data: {tag: 'pre'}, style: {whiteSpace: 'pre-wrap'}, content: [value]}]},
        });
    }
});

test('MDict document selectors address one glossary root without collapsing sibling or nested non-root selectors', async () => {
    const mdx = makeMdictFixture([{key: 'word', value: '<p class="sense">definition</p>'}]);
    const css = [
        'HTML  >  body .sense { color: red }',
        ':root body > p { color: blue }',
        'html + body { color: green }',
        'body body { color: teal }',
        'html bodyguard { color: purple }',
        'p/* , > */.sense[title="/* literal */"] { color: orange }',
        'p:nth-last-child(2n + 1 of p.sense, em) { color: gray }',
        'p:nth-child(2n + 1) { color: brown }',
    ].join('\n');
    const mdd = makeMdictFixture([{key: 'theme.css', value: css}], {mdd: true});
    const {files} = await createMdxImportData('selectors.mdx', {}, mdx.bytes, [{name: 'selectors.mdd', bytes: mdd.bytes}]);
    const styles = new TextDecoder().decode(files.get('styles.css'));
    const root = '[data-sc-class~="mdict-yomitan-content"]';
    const paragraph = '[data-sc-tag="p"]';
    const sense = '[data-sc-class~="sense"]';
    expect(styles).toContain(`${root}${root} ${sense}{ color: red }`);
    expect(styles).toContain(`${root}${root} > ${paragraph}{ color: blue }`);
    expect(styles).toContain(`${root} + ${root}{ color: green }`);
    expect(styles).toContain(`${root} ${root}{ color: teal }`);
    expect(styles).toContain(`${root} [data-sc-tag="bodyguard"]`);
    expect(styles).toContain(`${paragraph}${sense}[title="/* literal */"]`);
    expect(styles).toContain(`:nth-last-child(2n + 1 of ${paragraph}${sense}, [data-sc-tag="em"])`);
    expect(styles).toContain(':nth-child(2n + 1)');
});

test('invalid UTF-8 escapes stay literal without losing valid escapes in the same link or asset', async () => {
    const png = makeFixturePng([10, 20, 30, 255]);
    const mdx = makeMdictFixture([{
        key: 'source',
        value: '<a href="entry://%FF%20%E7%8C%AB%2520">cat</a><img src="a%FF%20%F0%A0%AE%B7%2F.png">',
    }]);
    const mdd = makeMdictFixture([{key: 'a%FF 𠮷%2F.png', value: png}], {mdd: true});
    const {files} = await createMdxImportData('mix.mdx', {}, mdx.bytes, [{name: 'mix.mdd', bytes: mdd.bytes}]);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {tag: 'a', href: '?query=%25FF%20%E7%8C%AB%2520&wildcards=off'},
        {tag: 'img', path: 'mdict-media/a%FF 𠮷%2F.png'},
    ]}});
    expect(files.get('mdict-media/a%FF 𠮷%2F.png')).toEqual(png);
});

test('empty redirects are reported once and cannot match a punctuation key under StripKey', async () => {
    const mdx = makeMdictFixture([
        {key: '-', value: 'dash'},
        {key: 'empty', value: '@@@LINK=\r\n'},
        {key: 'empty', value: '@@@LINK=  '},
    ], {stripKey: 'Yes'});
    const {files, phaseTimings} = await createMdxImportData('redirect.mdx', {}, mdx.bytes, []);
    expect(readRows(files).map(([term]) => term)).toEqual(['-']);
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:encode-banks')?.details?.unresolvedRedirectCount).toBe(1);
});

test('punctuation-only redirects require exact keys even when StripKey erases the spelling', async () => {
    const mdx = makeMdictFixture([
        {key: '-', value: 'dash'},
        {key: '!', value: 'bang'},
        {key: 'exact', value: '@@@LINK=-'},
        {key: 'missing', value: '@@@LINK=_'},
        {key: 'chain', value: '@@@LINK=missing'},
    ], {stripKey: 'Yes', keysPerBlock: 1});
    const {files, phaseTimings} = await createMdxImportData('punctuation.mdx', {}, mdx.bytes, []);
    const rows = readRows(files);
    expect(rows.map(([term]) => term).sort()).toEqual(['!', '-', 'exact']);
    expect(rows.find(([term]) => term === 'exact')?.[5]).toEqual(rows.find(([term]) => term === '-')?.[5]);
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:encode-banks')?.details?.unresolvedRedirectCount).toBe(2);
});

test('definition lists keep term and sense boundaries without showing document metadata or hidden text', async () => {
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<title>Document title</title><section><dl class="senses">',
            '<dt><abbr title="noun">n.</abbr></dt><dd>first</dd><dd>second</dd>',
            '</dl><hr><div hidden>hidden<img src="hidden.png"></div>example</section>',
        ].join('')}]);
    const {files, phaseTimings} = await createMdxImportData('list.mdx', {}, mdx.bytes, []);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {tag: 'div',
            data: {tag: 'section'},
            content: [
                {tag: 'div',
                    data: {tag: 'dl', class: 'senses'},
                    content: [
                        {tag: 'div', data: {tag: 'dt'}, content: [{tag: 'span', title: 'noun', content: ['n.']}]},
                        {tag: 'div', data: {tag: 'dd'}, content: ['first']},
                        {tag: 'div', data: {tag: 'dd'}, content: ['second']},
                    ]},
                {tag: 'br', data: {tag: 'hr'}},
                'example',
            ]},
    ]}});
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets')?.details?.missingReferencedAssetCount).toBe(0);
});

test('mixed good, absent, unreadable and unsupported images leave importable rows and alternate text', async () => {
    const png = makeFixturePng([10, 20, 30, 255]);
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<img src="good.png"><img src="missing.png" alt="missing">',
            '<img src="broken.png" alt="broken"><img src="broken.png">',
            '<img src="unsupported.bin" alt="unsupported">',
            '<img src="https://example.org/remote.png" alt="remote">',
        ].join('')}]);
    const mdd = makeMdictFixture([
        {key: 'broken.png', value: png},
        {key: 'good.png', value: png},
        {key: 'unsupported.bin', value: Uint8Array.of(1)},
    ], {mdd: true, compression: 'raw', recordBlockSize: png.length});
    mdd.bytes[mdd.recordDataOffset] = 3; // Only the first resource block is unreadable.
    const {files, phaseTimings} = await createMdxImportData('mixed.mdx', {}, mdx.bytes, [{name: 'mixed.mdd', bytes: mdd.bytes}]);
    const [row] = readRows(files);
    expect(row[5][0]).toMatchObject({
        content: {content: [{tag: 'img', path: 'mdict-media/good.png'}, 'missing', 'broken', 'unsupported', 'remote']},
    });
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets')?.details).toMatchObject({
        missingReferencedAssetCount: 2, assetLookupErrorCount: 1,
    });

    // The importer resolves every structured image when any image is present.
    // Exercise that boundary so passing conversion alone cannot hide a bad row.
    const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
    /** @type {import('dictionary-importer').ArchiveFileMap} */
    const fileMap = new Map();
    for (const [filename, bytes] of files) { fileMap.set(filename, {filename, bytes}); }
    expect(importer._archiveHasImageMediaFiles(fileMap)).toBe(true);
    const entry = importer._convertTermBankEntryV3(row, 'Mixed');
    /** @type {import('dictionary-importer').ImportRequirement[]} */
    const requirements = [];
    importer._formatStructuredContent(/** @type {import('dictionary-data').TermGlossaryStructuredContent} */ (entry.glossary[0]), entry, requirements);
    const {media} = await importer._resolveAsyncRequirements(requirements, fileMap);
    expect(media).toMatchObject([{path: 'mdict-media/good.png', content: png.buffer}]);
});

test('conversion and display agree on quoted CSS continuations and malformed URL tokens', async () => {
    const css = '.one{background:url("a\\\r\nb.png")}.two{background:url(bad(url(decoy.png))}';
    const mdx = makeMdictFixture([{key: 'word', value: '<div class="one">entry</div>'}]);
    const png = makeFixturePng([5, 10, 15, 255]);
    const mdd = makeMdictFixture([
        {key: 'theme.css', value: css},
        {key: 'ab.png', value: png},
        {key: 'decoy.png', value: png},
    ], {mdd: true});
    const {files} = await createMdxImportData('css.mdx', {}, mdx.bytes, [{name: 'css.mdd', bytes: mdd.bytes}]);
    const stylesheet = new TextDecoder().decode(files.get('styles.css'));
    expect(getMdictMediaPathsFromCss(stylesheet)).toEqual(['mdict-media/ab.png']);
    expect(files.get('mdict-media/ab.png')).toEqual(png);
    expect(files.has('mdict-media/decoy.png')).toBe(false);
});

test('quoted image-set candidates resolve relative MDD paths and exclude unrelated CSS strings', async () => {
    const mdx = makeMdictFixture([{key: 'word', value: '<span style="background: -webkit-image-set(\'inline.png\' 1x, \'absent.png\' 2x)">entry</span>'}]);
    const css = [
        String.raw`.one{background:IMAGE-SET(/* first */ "../images/a\2c b.png" type("image/png") 1x, '../images/b.png' 2x)}`,
        String.raw`.two{background:image-\73 et(linear-gradient(red, blue) 1x, u\72 l("../images/c.png" /* fallback */) 2x, "../images/d.png" 3x)}`,
        '.three{content:"image-set(fake.png)"; font-family:"decoy.png"; background:other-image-set("no.png")}',
    ].join('\n');
    const png = makeFixturePng([10, 20, 30, 255]);
    const paths = ['images/a,b.png', 'images/b.png', 'images/c.png', 'images/d.png', 'inline.png'];
    const mdd = makeMdictFixture([
        {key: 'css/theme.css', value: css},
        ...paths.map((key) => ({key, value: png})),
    ], {mdd: true});
    const {files, phaseTimings} = await createMdxImportData('set.mdx', {}, mdx.bytes, [{name: 'set.mdd', bytes: mdd.bytes}]);
    for (const path of paths) { expect(files.get(`mdict-media/${path}`), path).toEqual(png); }
    const stylesheet = new TextDecoder().decode(files.get('styles.css'));
    expect(getMdictMediaPathsFromCss(stylesheet)).toEqual(paths.slice(0, 4).map((path) => `mdict-media/${path}`));
    expect(stylesheet).toContain('type("image/png")');
    expect(stylesheet).toContain('other-image-set("no.png")');
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {style: {background: '-webkit-image-set(url("mdict-media/inline.png") 1x, url("mdict-media/absent.png") 2x)'}},
    ]}});
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets')?.details?.missingReferencedAssetCount).toBe(1);
});

test('above-root paths cannot shadow or reference a sibling image', async () => {
    const png = makeFixturePng([5, 10, 15, 255]);
    const mdx = makeMdictFixture([{key: 'word', value: '<img src="a.png"><img src="%2e%2e/a.png" alt="invalid">'}]);
    const mdd = makeMdictFixture([
        {key: '../a.png', value: Uint8Array.of(1)},
        {key: 'a.png', value: png},
    ], {mdd: true});
    const {files} = await createMdxImportData('paths.mdx', {}, mdx.bytes, [{name: 'paths.mdd', bytes: mdd.bytes}]);
    expect(files.get('mdict-media/a.png')).toEqual(png);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [{tag: 'img', path: 'mdict-media/a.png'}, 'invalid']}});
});

test('MDD directory segments normalize consistently for images, media links and sibling stylesheets', async () => {
    const png = makeFixturePng([1, 2, 3, 255]);
    const mdx = makeMdictFixture([{key: 'word', value: '<img src="icons/a%2520b.png"><a href="icons/a%2520b.png">icon</a>'}]);
    const mdd = makeMdictFixture([
        {key: '\\.\\icons\\\\a%20b.png', value: png},
        {key: '\\styles\\..\\icons\\theme.css', value: '.entry { background: url(a%2520b.png) }'},
    ], {mdd: true});
    const {files} = await createMdxImportData('paths.mdx', {}, mdx.bytes, [{name: 'paths.mdd', bytes: mdd.bytes}]);
    expect(files.get('mdict-media/icons/a%20b.png')).toEqual(png);
    expect(new TextDecoder().decode(files.get('styles.css'))).toContain('url("mdict-media/icons/a%20b.png")');
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {tag: 'img', path: 'mdict-media/icons/a%20b.png'},
        {tag: 'a', href: 'media:mdict-media/icons/a%2520b.png'},
    ]}});
});

test('blank MDict cross-references preserve their labels without navigating away', async () => {
    const links = ['entry://', 'bword://', 'd:', 'x:', 'entry://%20%09', 'entry://猫'];
    const mdx = makeMdictFixture([{key: 'word', value: links.map((href, index) => `<a href="${href}">see ${index}</a>`).join('')}]);
    const {files} = await createMdxImportData('links.mdx', {}, mdx.bytes, []);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: links.map((_, index) => ({
        tag: 'a',
        href: index === 5 ? '?query=%E7%8C%AB&wildcards=off' : '#',
        content: [`see ${index}`],
    }))}});
});

test('literal percent signs do not block adjacent path escapes in MDD resources or cross-references', async () => {
    const png = makeFixturePng([1, 2, 3, 255]);
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<img src="100%%20%E7%8C%AB%2F.png">',
            '<a href="entry://100%%20%E7%8C%AB">cross-reference</a>',
        ].join('')}]);
    const mdd = makeMdictFixture([
        {key: '100% 猫%2F.png', value: png},
        {key: '100% 猫/.png', value: Uint8Array.of(1)},
    ], {mdd: true});
    const {files} = await createMdxImportData('paths.mdx', {}, mdx.bytes, [{name: 'paths.mdd', bytes: mdd.bytes}]);
    expect(files.get('mdict-media/100% 猫%2F.png')).toEqual(png);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {tag: 'img', path: 'mdict-media/100% 猫%2F.png'},
        {tag: 'a', href: '?query=100%25%20%E7%8C%AB&wildcards=off'},
    ]}});
});

test('empty resources preserve image alternatives and do not mask playable media sources', async () => {
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<img src="zero.png" alt="external"><img src="data:image/png;base64," alt="embedded">',
            '<video><source src="zero.png"><source src="data:video/mp4,"><source src="clip.mp4">watch</video>',
            '<a href="zero.png">unavailable</a>',
        ].join('')}]);
    const mdd = makeMdictFixture([
        {key: 'clip.mp4', value: Uint8Array.of(1, 2, 3)},
        {key: 'zero.png', value: new Uint8Array(0)},
    ], {mdd: true});
    const {files, phaseTimings} = await createMdxImportData('empty.mdx', {}, mdx.bytes, [{name: 'empty.mdd', bytes: mdd.bytes}]);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        'external',
        'embedded',
        {tag: 'a', href: 'media:mdict-media/clip.mp4', content: ['watch']},
        {tag: 'a', href: '#', content: ['unavailable']},
    ]}});
    expect(files.get('mdict-media/clip.mp4')).toEqual(Uint8Array.of(1, 2, 3));
    expect(files.has('mdict-media/zero.png')).toBe(false);
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets')?.details?.missingReferencedAssetCount).toBe(1);
});

test('media links skip missing alternatives, keep fallback labels and disable unavailable resources', async () => {
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<audio>\n<source src="missing.mp3">\n<source src="sound://VOICE.wav">\n<source src="unused.wav">\n</audio>',
            '<video src=" "><source src="absent.mp4"><source src="clip.mp4">watch</video>',
            '<a href="missing.pdf">notes</a><a href="sound://missing.wav">listen</a>',
        ].join('')}]);
    const mdd = makeMdictFixture(['voice.wav', 'unused.wav', 'clip.mp4'].map((key) => ({key, value: Uint8Array.of(5)})), {mdd: true});
    const {files, phaseTimings} = await createMdxImportData('media.mdx', {enableAudio: true}, mdx.bytes, [{name: 'media.mdd', bytes: mdd.bytes}]);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {tag: 'a', href: 'media:mdict-media/VOICE.wav', content: ['audio']},
        {tag: 'a', href: 'media:mdict-media/clip.mp4', content: ['watch']},
        {tag: 'a', href: '#', content: ['notes']},
        {tag: 'a', href: '#', content: ['listen']},
    ]}});
    expect(files.get('mdict-media/VOICE.wav')).toEqual(Uint8Array.of(5));
    expect(files.get('mdict-media/clip.mp4')).toEqual(Uint8Array.of(5));
    expect(files.has('mdict-media/unused.wav')).toBe(false);
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets')?.details?.missingReferencedAssetCount).toBe(2);
});

test('embedded and MDD plain text links keep their bytes through import', async () => {
    const mdx = makeMdictFixture([{
        key: 'word',
        value: [
            '<a href="data:text/plain;charset=utf-8,Reading%20%E7%8C%AB">notes</a>',
            '<a href="data:,Brief%20note">brief</a><a href="notes.TXT">file</a>',
        ].join(''),
    }]);
    const mdd = makeMdictFixture([
        {key: 'notes.TXT', value: new TextEncoder().encode('猫の読み')},
    ], {mdd: true});
    const {files} = await createMdxImportData('notes.mdx', {}, mdx.bytes, [{name: 'notes.mdd', bytes: mdd.bytes}]);
    const paths = ['mdict-media/embedded/text/000001.txt', 'mdict-media/embedded/text/000002.txt', 'mdict-media/notes.TXT'];
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: paths.map((path) => ({tag: 'a', href: 'media:' + path}))}});
    const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
    /** @type {import('dictionary-importer').ArchiveFileMap} */
    const fileMap = new Map();
    for (const [filename, bytes] of files) { fileMap.set(filename, {filename, bytes}); }
    /** @type {Map<string, string>} */
    const stored = new Map();
    await importer._importMdictMediaFiles(fileMap, 'Notes', [], async (items) => {
        for (const {path, mediaType, content} of items) {
            expect(mediaType).toBe('text/plain;charset=utf-8');
            stored.set(path, new TextDecoder().decode(content));
        }
    });
    expect(stored.size).toBe(3);
    expect(paths.map((path) => stored.get(path))).toEqual(['Reading 猫', 'Brief note', '猫の読み']);
});

test('inline text notes honor their declared charset without altering binary or undecodable data', async () => {
    const mdx = makeMdictFixture([{
        key: 'word',
        value: [
            'text/plain;charset=Shift_JIS,%94%4C',
            ';CHARSET=windows-1252;base64,Y2Fm6Q==',
            'text/plain;charset=&quot;UTF-16LE&quot;,%2B%73',
            'text/plain;charset=UTF-16,%FE%FF%73%2B',
            'text/plain;charset=x-unknown,%94%4C',
            'text/plain;charset=shift_jis,%94',
            'application/octet-stream;charset=shift_jis,%94%4C',
        ].map((data) => `<a href="data:${data}">note</a>`).join(''),
    }]);
    const {files} = await createMdxImportData('notes.mdx', {}, mdx.bytes, []);
    const encoder = new TextEncoder();
    expect([...files].filter(([path]) => path.startsWith('mdict-media/')).map(([, bytes]) => bytes)).toEqual([
        encoder.encode('猫'),
        encoder.encode('café'),
        encoder.encode('猫'),
        encoder.encode('猫'),
        Uint8Array.of(0x94, 0x4c),
        Uint8Array.of(0x94),
        Uint8Array.of(0x94, 0x4c),
    ]);
});

test('quoted note metadata cannot override the charset or select base64 decoding', async () => {
    const mdx = makeMdictFixture([{
        key: 'word',
        value: [
            '<a href=\'data:text/plain;name="a;charset=windows-1252;b";charset=UTF-8,%E7%8C%AB\'>first</a>',
            '<a href=\'data:text/plain;name="a;base64;b";charset=Shift_JIS,%94%4C\'>second</a>',
        ].join(''),
    }]);
    const {files} = await createMdxImportData('notes.mdx', {}, mdx.bytes, []);
    for (const file of ['000001.txt', '000002.txt']) {
        expect(files.get('mdict-media/embedded/text/' + file)).toEqual(new TextEncoder().encode('猫'));
    }
});

test('media fallbacks select compatible, storable data and retain their MIME types through import', async () => {
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<video src="gone.mp4"><source src="legacy.avi"><source src="clip.MP4">watch</video>',
            '<video><source src="data:video/unknown,ignored"><source src="data:video/webm;base64,AQID">embedded</video>',
            '<video src="data:video/mp4,mp4">inline mp4</video>',
            '<audio><source src="data:image/png,wrong"><source src="data:audio/webm,webm">listen</audio>',
            '<video><source src="legacy.avi">no supported format</video>',
        ].join('')}]);
    const mdd = makeMdictFixture([
        {key: 'legacy.avi', value: Uint8Array.of(9)},
        {key: 'clip.MP4', value: Uint8Array.of(7, 8)},
    ], {mdd: true});
    const {files, phaseTimings} = await createMdxImportData('clips.mdx', {enableAudio: true}, mdx.bytes, [{name: 'clips.mdd', bytes: mdd.bytes}]);
    const paths = [
        'mdict-media/clip.MP4',
        'mdict-media/embedded/video/000001.webm',
        'mdict-media/embedded/video/000002.mp4',
        'mdict-media/embedded/audio/000003.weba',
    ];
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        ...paths.map((path) => ({tag: 'a', href: 'media:' + path})),
        {tag: 'a', href: '#', content: ['no supported format']},
    ]}});
    expect([...files.keys()].filter((path) => path.startsWith('mdict-media/')).sort()).toEqual([...paths].sort());
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets')?.details?.missingReferencedAssetCount).toBe(0);
    const importer = new DictionaryImporter(new DictionaryImporterMediaLoader());
    /** @type {import('dictionary-importer').ArchiveFileMap} */
    const fileMap = new Map();
    for (const [filename, bytes] of files) { fileMap.set(filename, {filename, bytes}); }
    /** @type {Map<string, string>} */
    const stored = new Map();
    await importer._importMdictMediaFiles(fileMap, 'Clips', [], async (items) => {
        for (const {path, mediaType} of items) { stored.set(path, mediaType); }
    });
    expect(paths.map((path) => stored.get(path))).toEqual(['video/mp4', 'video/webm', 'video/mp4', 'audio/webm']);
});

test('embedded legacy MIME spellings produce media paths understood by the importer', async () => {
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<img src="data:image/jpg;base64,AQID"><img src="data:image/x-png;base64,AQID">',
            '<img src="data:image/x-icon;base64,AQID"><audio src="data:audio/x-wav;base64,AQID"></audio>',
        ].join('')}]);
    const {files} = await createMdxImportData('legacy.mdx', {enableAudio: true}, mdx.bytes, []);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {tag: 'img', path: 'mdict-media/embedded/image/000001.jpg'},
        {tag: 'img', path: 'mdict-media/embedded/image/000002.png'},
        {tag: 'img', path: 'mdict-media/embedded/image/000003.ico'},
        {tag: 'a', href: 'media:mdict-media/embedded/audio/000004.wav'},
    ]}});
});

test.each([false, true])('nested media sources respect audio=%s, fallback text and explicit src', async (enableAudio) => {
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<audio><source src=""><source src="read.wav"><source src="unused.wav">read</audio>',
            '<video><source src="clip.mp4">watch</video>',
            '<video src="clip.mp4"><source src="unused.mp4"></video>',
        ].join('')}]);
    const mdd = makeMdictFixture(['read.wav', 'unused.wav', 'clip.mp4', 'unused.mp4'].map((key) => ({
        key, value: Uint8Array.of(1),
    })), {mdd: true});
    const {files} = await createMdxImportData('media.mdx', {enableAudio}, mdx.bytes, [{name: 'media.mdd', bytes: mdd.bytes}]);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {tag: 'a', href: enableAudio ? 'media:mdict-media/read.wav' : '#', content: ['read']},
        {tag: 'a', href: 'media:mdict-media/clip.mp4', content: ['watch']},
        {tag: 'a', href: 'media:mdict-media/clip.mp4', content: ['video']},
    ]}});
    expect(files.has('mdict-media/read.wav')).toBe(enableAudio);
    expect(files.has('mdict-media/clip.mp4')).toBe(true);
    expect(files.has('mdict-media/unused.wav')).toBe(false);
    expect(files.has('mdict-media/unused.mp4')).toBe(false);
});

test('embedded image data ignores surrounding URL whitespace and fragments but keeps encoded hashes', async () => {
    const mdx = makeMdictFixture([{key: 'word',
        value: [
            '<img src="  data:image/png;base64,AQID#preview  ">',
            '<img src="data:image/png,%23%00%FF#view">',
            '<a href="data:../bogus,value">link</a>',
        ].join('')}]);
    const {files} = await createMdxImportData('data.mdx', {}, mdx.bytes, []);
    expect(files.get('mdict-media/embedded/image/000001.png')).toEqual(Uint8Array.of(1, 2, 3));
    expect(files.get('mdict-media/embedded/image/000002.png')).toEqual(Uint8Array.of(35, 0, 255));
    expect(files.get('mdict-media/embedded/asset/000003.bin')).toEqual(new TextEncoder().encode('value'));
});

test('MDict image sizes respect inline precedence, units and automatic aspect ratios', async () => {
    const value = [
        '<img src="icon.png" width="36" height="20" style="WIDTH: 1.5EM !important; width: 9em; vertical-align:MiDdLe">',
        '<img src="icon.png" width="48" height="40" style="width: auto; height: 12.5px;vertical-align:-1px">',
        '<img src="icon.png" width="15" height="20" style="width: 50%; height: -2px">',
        '<img src="icon.png" style="/* width: 92px; */width:.75em; height:1em; height:invalid">',
        '<img src="icon.png" width="256" style="height: 2em">',
    ].join('');
    const mdx = makeMdictFixture([{key: 'illustrated', value}]);
    const mdd = makeMdictFixture([{key: 'icon.png', value: makeFixturePng([1, 2, 3, 255])}], {mdd: true});
    const {files} = await createMdxImportData('icons.mdx', {}, mdx.bytes, [{name: 'icons.mdd', bytes: mdd.bytes}]);
    const image = {tag: 'img', path: 'mdict-media/icon.png', data: {tag: 'img'}};
    const root = readRows(files)[0][5][0];
    expect(root).toHaveProperty('content.content', [
        {...image, width: 1.5, sizeUnits: 'em', verticalAlign: 'middle'},
        {...image, height: 12.5, sizeUnits: 'px'},
        {...image, width: 15, height: 20},
        {...image, width: 0.75, height: 1, sizeUnits: 'em'},
        {...image, height: 2, sizeUnits: 'em'},
    ]);
});

test('MDict inline CSS resolves priority before collecting media or writing structured styles', async () => {
    const png = makeFixturePng([44, 78, 112, 255]);
    const value = [
        '<span style="background:url(old.png); background-image:url(icon.png) !/**/Important; background:none;',
        'color:red!important; color:blue; color:green !IMPORTANT; font-weight:bold!important;',
        'text-decoration:underline!important; text-decoration-line:none">definition</span>',
        '<a href="entry://犬" style="font-family:&quot;literal !important&quot;; color:teal; color: !important">link</a>',
    ].join('');
    const mdx = makeMdictFixture([{key: '猫', value}]);
    const mdd = makeMdictFixture([{key: 'icon.png', value: png}], {mdd: true});
    const {files, phaseTimings} = await createMdxImportData('priority.mdx', {}, mdx.bytes, [{name: 'priority.mdd', bytes: mdd.bytes}]);
    expect(readRows(files)[0][5][0]).toMatchObject({content: {content: [
        {tag: 'span', style: {background: 'url("mdict-media/icon.png")', color: 'green', fontWeight: 'bold', textDecorationLine: 'underline'}},
        {tag: 'a', style: {fontFamily: '"literal !important"', color: 'teal'}},
    ]}});
    expect(files.get('mdict-media/icon.png')).toEqual(png);
    expect(phaseTimings.find(({phase}) => phase === 'prepare-mdx:materialize-assets')?.details?.missingReferencedAssetCount).toBe(0);
});
