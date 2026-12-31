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
import {createServer} from 'node:http';
import {makeFixturePng, makeMdictFixture} from '../util/mdict-binary-fixture.js';
import {INLINE_STYLE_SCOPE_TITLE, makeInlineStyleScopeFixture} from '../util/mdict-inline-style-fixture.js';
import {expect, test} from './playwright-util.js';

/**
 * @template [T=unknown]
 * @param {import('@playwright/test').Page} page
 * @param {string} action
 * @param {Record<string, unknown>} [params]
 * @returns {Promise<T>}
 */
async function api(page, action, params = {}) {
    return await page.evaluate(async (message) => {
        return await new Promise((resolve, reject) => {
            chrome.runtime.sendMessage(message, (/** @type {{error?: {message?: string}, result?: T}|undefined} */ response) => {
                const error = chrome.runtime.lastError ?? response?.error;
                if (error) {
                    reject(new Error(error.message ?? 'Runtime API failed'));
                } else {
                    resolve(/** @type {T} */ (response?.result));
                }
            });
        });
    }, {action, params});
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function imagePaths(value) {
    const pending = [value];
    const paths = new Set();
    while (pending.length > 0) {
        const item = pending.pop();
        if (Array.isArray(item)) {
            pending.push(...item);
        } else if (typeof item === 'object' && item !== null) {
            const record = /** @type {Record<string, unknown>} */ (item);
            if (record.tag === 'img' && typeof record.path === 'string') { paths.add(record.path); }
            pending.push(...Object.values(record));
        }
    }
    return [...paths];
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} text
 * @returns {Promise<unknown>}
 */
async function lookup(page, text) {
    return await api(page, 'termsFind', {
        text,
        details: {matchType: 'exact', deinflect: false, primaryReading: ''},
        optionsContext: {depth: 0, url: page.url()},
    });
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} extensionBaseUrl
 * @param {Array<{name: string, mimeType: string, buffer: Buffer}>} files
 * @param {string} title
 * @returns {Promise<void>}
 */
async function importFiles(page, extensionBaseUrl, files, title) {
    await page.goto(`${extensionBaseUrl}/settings.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('button#dictionary-import-button').click();
    await page.locator('#dictionary-import-file-input').setInputFiles(files);
    await expect(page.locator('#dictionary-import-modal')).toBeHidden({timeout: 30_000});
    await expect(async () => {
        const info = /** @type {Array<{title: string}>} */ (await api(page, 'getDictionaryInfo'));
        expect(info.map((item) => item.title)).toStrictEqual([title]);
    }).toPass({timeout: 60_000});
    await expect(page.locator('id=dictionaries')).toHaveText('Dictionaries (1 installed, 1 enabled)', {timeout: 30_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} title
 * @param {string} path
 * @param {Uint8Array} expected
 * @returns {Promise<void>}
 */
async function assertStoredMedia(page, title, path, expected) {
    const media = /** @type {Array<{content: string}>} */ (await api(page, 'getMedia', {targets: [{dictionary: title, path}]}));
    expect(media, `Stored media: ${path}`).toHaveLength(1);
    expect(Buffer.from(media[0].content, 'base64')).toStrictEqual(Buffer.from(expected));
}

test('ZIP images with skipped metadata render pixels after import and reopening', async ({page, context, extensionId}) => {
    test.setTimeout(180_000);
    const title = 'Unknown image dimensions';
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const png = makeFixturePng([20, 180, 40, 255]);
    const zip = new JSZip();
    zip.file('index.json', JSON.stringify({title, revision: '1', format: 3}));
    zip.file('image.png', png);
    zip.file('term_bank_1.json', JSON.stringify([
        ['Media', '', '', '', 0, [{
            type: 'structured-content',
            content: [
                {tag: 'img', path: 'image.png', width: 0, height: 0},
                {tag: 'img', path: 'image.png', width: 0.25, height: 0.125, sizeUnits: 'px'},
            ],
        }], 1, ''],
    ]));
    await importFiles(page, extensionBaseUrl, [{
        name: 'images.zip', mimeType: 'application/zip', buffer: await zip.generateAsync({type: 'nodebuffer'}),
    }], title);
    await assertStoredMedia(page, title, 'image.png', png);
    expect(JSON.stringify(await lookup(page, 'Media'))).toContain('"width":0,"height":0');
    await api(page, 'modifySettings', {
        targets: [{
            action: 'set',
            path: 'general.enableWanakana',
            value: false,
            scope: 'profile',
            optionsContext: {depth: 0, url: `${extensionBaseUrl}/search.html`},
        }],
        source: 'unknown-image-dimensions-test',
    });

    const reopened = await context.newPage();
    await page.close();
    await reopened.goto(`${extensionBaseUrl}/search.html`);
    await expect(reopened.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await assertStoredMedia(reopened, title, 'image.png', png);
    await reopened.locator('#search-textbox').fill('Media');
    await reopened.locator('#search-button').click();
    const canvases = reopened.locator('#dictionary-entries canvas.gloss-image');
    await expect(canvases).toHaveCount(2, {timeout: 30_000});
    await expect(canvases.first()).toHaveAttribute('width', '100');
    await expect(canvases.first()).toHaveAttribute('height', '100');
    await expect(canvases.nth(1)).toHaveAttribute('width', '1');
    await expect(canvases.nth(1)).toHaveAttribute('height', '1');
    await expect(canvases.first()).toBeVisible();
    // Transferred canvases cannot be read on the page. Decode a browser screenshot
    // in a separate canvas to verify the actual drawing worker's visible output.
    await expect(async () => {
        const screenshot = await canvases.first().screenshot();
        const pixel = await reopened.evaluate(async (bytes) => {
            const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], {type: 'image/png'}));
            try {
                const canvas = document.createElement('canvas');
                canvas.width = bitmap.width;
                canvas.height = bitmap.height;
                const ctx = canvas.getContext('2d');
                if (ctx === null) { throw new Error('No screenshot canvas context'); }
                ctx.drawImage(bitmap, 0, 0);
                return [...ctx.getImageData(Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1).data];
            } finally {
                bitmap.close();
            }
        }, [...screenshot]);
        expect(pixel).toStrictEqual([20, 180, 40, 255]);
    }).toPass({timeout: 30_000});
    await reopened.close();
});

test('MDX live searches preserve the previous definition and submit only one history entry', async ({page, extensionId}) => {
    const title = 'Live search history';
    const base = 'chrome-extension://' + extensionId;
    const mdx = makeMdictFixture([
        {key: '犬', value: '<a href="entry://猫">see cat</a>'},
        {key: '猫', value: 'cat definition'},
        {key: '鳥', value: 'bird definition'},
        {key: '小鳥', value: 'chick definition'},
    ], {title});
    await importFiles(page, base, [
        {name: 'History.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
    ], title);
    await page.goto(base + '/search.html?query=犬');
    const results = page.locator('#dictionary-entries');
    const input = page.locator('#search-textbox');
    await results.getByText('see cat').click();
    await expect(results).toContainText('cat definition');
    const initial = await page.evaluate(() => history.length);
    await input.fill('鳥');
    await expect(results).toContainText('bird definition');
    await input.fill('小鳥');
    await expect(results).toContainText('chick definition');
    await input.press('Enter');
    await expect(results).toContainText('chick definition');
    expect(await page.evaluate(() => history.length)).toBe(initial + 1);
    await page.goBack();
    await expect(input).toHaveValue('猫');
    await expect(results).toContainText('cat definition');
    expect(new URL(page.url()).searchParams.get('wildcards')).toBe('off');
    await page.goBack();
    await expect(results).toContainText('see cat');
    await page.goForward();
    await expect(results).toContainText('cat definition');
    await page.goForward();
    await expect(results).toContainText('chick definition');
    await page.locator('#clear-button').click();
    await expect(input).toHaveValue('');
    await input.fill('鳥');
    await expect(results).toContainText('bird definition');
    await page.locator('#search-button').click();
    await page.goBack();
    await expect(input).toHaveValue('小鳥');
    await expect(results).toContainText('chick definition');

    // Reloading at the link destination discards the in-memory history map.
    // Going Back still revisits a complete lookup, not an editable draft.
    await input.fill('犬');
    await results.getByText('see cat').click();
    await expect(results).toContainText('cat definition');
    await page.reload();
    await expect(results).toContainText('cat definition');
    await page.goBack();
    await expect(results).toContainText('see cat');
    await input.fill('鳥');
    await expect(results).toContainText('bird definition');
    await input.press('Enter');
    await expect(results).toContainText('bird definition');
    await page.goBack();
    await expect(input).toHaveValue('犬');
    await expect(results).toContainText('see cat');
    await page.goForward();
    await expect(results).toContainText('bird definition');
});

test('MDX search keeps both navigation directions across dictionary toggles', async ({page, extensionId}) => {
    const title = 'MDict navigation';
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const entries = [{key: '犬', value: 'dog'}, {key: '猫', value: 'cat'}, {key: '鳥', value: 'bird'}];
    const mdx = makeMdictFixture(entries, {title});
    await importFiles(page, extensionBaseUrl, [
        {name: 'Navigation.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
    ], title);
    await page.goto(extensionBaseUrl + '/search.html');
    const root = page.locator('html');
    await expect(root).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    const results = page.locator('#dictionary-entries');
    for (const {key, value} of entries) {
        await page.evaluate((query) => {
            window.dispatchEvent(new CustomEvent('manabitan-e2e-trigger-search', {detail: {query}}));
        }, key);
        await expect(results).toContainText(value);
    }
    await page.evaluate(() => history.back());
    await expect(results).toContainText('cat');
    for (const enabled of [false, true]) {
        await api(page, 'modifySettings', {
            targets: [{
                action: 'set',
                path: 'dictionaries[0].enabled',
                value: enabled,
                scope: 'profile',
                optionsContext: {depth: 0, url: page.url()},
            }],
            source: 'mdict-history-test',
        });
        await expect(page.locator('#no-dictionaries')).toBeVisible({visible: !enabled});
        if (enabled) { await expect(results).toContainText('cat'); }
        await expect(root).toHaveAttribute('data-has-navigation-previous', 'true');
        await expect(root).toHaveAttribute('data-has-navigation-next', 'true');
    }
    await page.evaluate(() => history.forward());
    await expect(results).toContainText('bird');
    await page.evaluate(() => history.go(-2));
    await expect(results).toContainText('dog');
});

test('Search clears old readings on dictionary toggles and while a long draft awaits submit', async ({page, extensionId}) => {
    const title = 'Search reading';
    const base = 'chrome-extension://' + extensionId;
    const zip = new JSZip();
    zip.file('index.json', JSON.stringify({title, revision: '1', format: 3}));
    zip.file('term_bank_1.json', JSON.stringify([['猫', 'ねこ', '', '', 0, ['cat'], 1, '']]));
    await importFiles(page, base, [{
        name: 'readings.zip', mimeType: 'application/zip', buffer: await zip.generateAsync({type: 'nodebuffer'}),
    }], title);
    await page.goto(base + '/search.html?query=猫');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    const parser = page.locator('#query-parser-content');
    const reading = parser.locator('rt');
    await expect(reading).toHaveText('ねこ');
    for (const enabled of [false, true]) {
        await api(page, 'modifySettings', {
            targets: [{
                action: 'set',
                path: 'dictionaries[0].enabled',
                value: enabled,
                scope: 'profile',
                optionsContext: {depth: 0, url: page.url()},
            }],
            source: 'search-reading-test',
        });
        await expect(page.locator('#no-dictionaries')).toBeVisible({visible: !enabled});
        await expect(parser).toHaveAttribute('data-parsed', 'true');
        await expect(reading).toHaveText(enabled ? ['ねこ'] : []);
    }
    const input = page.locator('#search-textbox');
    await input.fill('犬'.repeat(257));
    await expect(page.locator('#dictionary-entries')).toBeEmpty();
    await expect(page.locator('#query-parser-container')).toBeHidden();
    await expect(parser).toHaveText('');
    await input.fill('猫');
    await expect(reading).toHaveText('ねこ');
    await expect(page.locator('#dictionary-entries')).toContainText('cat');
});

test('MDX entry links retain significant whitespace through Back and Forward', async ({page, extensionId}) => {
    const title = 'MDict literal links';
    const base = 'chrome-extension://' + extensionId;
    const target = '\u00a0猫\u00a0';
    const mdx = makeMdictFixture([
        {key: '犬', value: '<a href="entry://%C2%A0猫%C2%A0">linked cat</a>'},
        {key: '猫', value: 'plain definition'},
        {key: target, value: '@@@LINK=別名'},
        {key: '別名', value: 'linked definition'},
    ], {title, stripKey: 'No'});
    await importFiles(page, base, [
        {name: 'Links.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
    ], title);
    await page.goto(base + '/search.html?query=犬');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    expect(JSON.stringify(await lookup(page, target))).toContain('linked definition');
    const entries = page.locator('#dictionary-entries');
    const link = entries.locator('a.gloss-link').filter({hasText: 'linked cat'});
    await link.click();
    await expect(entries).toContainText('linked definition');
    await expect(entries).not.toContainText('plain definition');
    await expect(page.locator('#search-textbox')).toHaveValue(target);
    await page.evaluate(() => history.back());
    await expect(link).toBeVisible();
    await page.evaluate(() => history.forward());
    await expect(entries).toContainText('linked definition');
});

test('MDX scans whole supplementary kanji and decodes valid escapes beside a literal percent byte', async ({page, extensionId}) => {
    const title = 'MDict Unicode scan';
    const base = 'chrome-extension://' + extensionId;
    const target = '猫%FF 𠮷';
    const mdx = makeMdictFixture([
        {key: '𠮷野', value: '<a href="entry://猫%FF%20%F0%A0%AE%B7">see linked cat</a><img src="a%FF%20%F0%A0%AE%B7.png">'},
        {key: target, value: 'linked definition'},
        {key: '\u{32421}', value: 'Extension J definition'},
    ], {title, stripKey: 'No', keysPerBlock: 1});
    const png = makeFixturePng([80, 40, 0, 255]);
    const mdd = makeMdictFixture([{key: 'a%FF 𠮷.png', value: png}], {mdd: true});
    await importFiles(page, base, [
        {name: 'Unicode.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'Unicode.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await page.goto(base + '/search.html?query=𠮷野');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    const parsed = await api(page, 'parseText', {
        text: ['𠮷野山', '\u{32421}'],
        optionsContext: {depth: 0, url: page.url()},
        scanLength: 2,
        useInternalParser: true,
        useMecabParser: false,
        useAllFrequencyDictionaries: false,
    });
    expect(parsed).toMatchObject([
        {content: [[{text: '𠮷野', headwords: [[{term: '𠮷野'}]]}], [{text: '山'}]]},
        {content: [[{text: '\u{32421}', headwords: [[{term: '\u{32421}'}]]}]]},
    ]);
    await assertStoredMedia(page, title, 'mdict-media/a%FF 𠮷.png', png);
    const entries = page.locator('#dictionary-entries');
    await entries.locator('a.gloss-link').filter({hasText: 'see linked cat'}).click();
    await expect(entries).toContainText('linked definition');
    await expect(page.locator('#search-textbox')).toHaveValue(target);
});

test('MDX folder drop reserves Settings through the last MDD read and imports the pair once', async ({page, extensionId}) => {
    const title = 'MDict folder reservation';
    const png = makeFixturePng([20, 90, 180, 255]);
    const mdx = makeMdictFixture([{key: '辞書', value: '<div>paired illustration<img src="icon.png"></div>'}], {title});
    const mdd = makeMdictFixture([{key: 'icon.png', value: png}], {mdd: true});
    await page.goto('chrome-extension://' + extensionId + '/settings.html');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    const button = page.locator('#dictionary-import-button');
    await button.click();
    const locked = await page.locator('#dictionary-drop-file-zone').evaluate(async (zone, sources) => {
        const items = sources.map(({name, bytes}) => ({
            webkitGetAsEntry: () => ({
                name,
                fullPath: '/folder/' + name,
                isFile: true,
                file: (/** @type {(value: File) => void} */ resolve) => {
                    const file = new File([new Uint8Array(bytes)], name);
                    if (name.endsWith('.mdd')) {
                        document.addEventListener('release-mdd', () => resolve(file), {once: true});
                        document.dispatchEvent(new Event('reading-mdd'));
                    } else {
                        resolve(file);
                    }
                },
            }),
        }));
        const reading = new Promise((resolve) => { document.addEventListener('reading-mdd', resolve, {once: true}); });
        const event = new Event('drop', {cancelable: true});
        Object.defineProperty(event, 'dataTransfer', {value: {items}});
        zone.dispatchEvent(event);
        await reading;
        const disabled = document.querySelector('#dictionary-import-button:disabled') !== null;
        document.dispatchEvent(new Event('release-mdd'));
        return disabled;
    }, [{name: 'Book.mdx', bytes: [...mdx.bytes]}, {name: 'Book.mdd', bytes: [...mdd.bytes]}]);
    expect(locked).toBe(true);
    await expect(page.locator('id=dictionaries')).toHaveText('Dictionaries (1 installed, 1 enabled)', {timeout: 30_000});
    await expect(button).toBeEnabled();
    await assertStoredMedia(page, title, 'mdict-media/icon.png', png);
    expect(JSON.stringify(await lookup(page, '辞書'))).toContain('paired illustration');
});

test('MDX compact illustrations keep their dimensions and keyboard destinations', async ({page, context, extensionId}) => {
    const title = 'MDict keyboard images';
    const base = 'chrome-extension://' + extensionId;
    const mdx = makeMdictFixture([
        {
            key: '猫',
            value: [
                '<a href="entry://犬"><img src="icon.png" alt="Dog" style="width:2em;height:1em"></a>',
                '<img src="icon.png" alt="Diagram" width="640" height="480" style="width:32px;height:16px;vertical-align:middle">',
            ].join(' '),
        },
        {key: '犬', value: 'linked definition'},
    ], {title});
    const png = makeFixturePng([38, 119, 184, 255]);
    const mdd = makeMdictFixture([{key: 'icon.png', value: png}], {mdd: true});
    await importFiles(page, base, [
        {name: 'Icons.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'Icons.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await api(page, 'modifySettings', {
        targets: [{
            action: 'set',
            scope: 'profile',
            path: 'general.glossaryLayoutMode',
            value: 'compact',
            optionsContext: {depth: 0, url: base + '/search.html'},
        }],
        source: 'compact-images-test',
    });
    await page.goto(base + '/search.html?query=猫');
    const entries = page.locator('#dictionary-entries');
    const link = entries.locator('a.gloss-link');
    const image = entries.locator('a.gloss-image-link');
    const linkedCanvas = link.locator('canvas');
    const canvas = image.locator('canvas');
    await expect(link).toBeVisible();
    await expect(linkedCanvas).toBeHidden();
    await expect(link).toHaveAccessibleName('Dog');
    await link.focus();
    await expect(linkedCanvas).toBeVisible();
    await expect(link.locator('.gloss-image-link')).toHaveAttribute('data-size-units', 'em');
    await page.keyboard.press('Tab');
    await expect(canvas).toHaveAttribute('width', '32');
    await expect(canvas).toHaveAttribute('height', '16');
    await expect(image).toBeFocused();
    await expect(image).toHaveAttribute('data-vertical-align', 'middle');
    await expect(image).toHaveAccessibleName('Diagram');
    await expect(canvas).toBeVisible();
    await expect(linkedCanvas).toBeHidden();
    const opened = context.waitForEvent('page');
    await page.keyboard.press('Enter');
    const tab = await opened;
    await tab.waitForURL(/^blob:/u);
    expect(await tab.evaluate(async () => [...new Uint8Array(await (await fetch(location.href)).arrayBuffer())])).toEqual([...png]);
    await tab.close();
    await link.press('Enter');
    await expect(entries).toContainText('linked definition');
    await page.evaluate(() => history.back());
    await expect(image).toBeVisible();
});

test('MDX audio-only resources survive import, reopening and a real media-link click', async ({page, context, extensionId}) => {
    test.setTimeout(180_000);
    const title = 'MDict audio regression';
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    // Valid mono, unsigned 8-bit PCM; no dependency on a browser audio encoder.
    const wav = Buffer.alloc(76, 128);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(8000, 28);
    wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(wav.length - 44, 40);
    const mdx = makeMdictFixture([{
        key: '\u97f3\u58f0',
        value: '<a class="audio" href="audio/ping%252Fname.WAV">play audio</a><a href="sound://disabled.wav">disabled sound</a><a href="entry://">empty reference</a>',
    }], {title});
    const mdd = makeMdictFixture([
        {key: '\\audio\\ping%2Fname.WAV', value: wav},
        {key: '\\disabled.wav', value: wav},
    ], {mdd: true, recordBlockSize: 11, keysPerBlock: 1});
    await importFiles(page, extensionBaseUrl, [
        {name: 'audio.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'audio.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    const path = 'mdict-media/audio/ping%2Fname.WAV';
    await assertStoredMedia(page, title, path, wav);
    expect(await api(page, 'getMedia', {targets: [{dictionary: title, path: 'mdict-media/disabled.wav'}]})).toStrictEqual([]);
    const reopened = await context.newPage();
    await page.close();
    await reopened.goto(`${extensionBaseUrl}/search.html`);
    await expect(reopened.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await assertStoredMedia(reopened, title, path, wav);
    await reopened.locator('#search-textbox').fill('\u97f3\u58f0');
    await reopened.locator('#search-button').click();
    const link = reopened.locator('#dictionary-entries [data-sc-class~="audio"]').first();
    await expect(link).toHaveText('play audio', {timeout: 30_000});
    const empty = reopened.locator('#dictionary-entries a').filter({hasText: 'empty reference'}).first();
    await expect(empty).not.toHaveAttribute('href');
    await empty.click();
    await expect(link).toBeVisible();
    const opened = context.waitForEvent('page');
    await link.click();
    const mediaTab = await opened;
    await mediaTab.waitForURL(/^blob:/u);
    await mediaTab.waitForLoadState('domcontentloaded');
    const fetched = await mediaTab.evaluate(async () => {
        const response = await fetch(location.href);
        return {type: response.headers.get('content-type'), bytes: [...new Uint8Array(await response.arrayBuffer())], hasOpener: window.opener !== null};
    });
    expect(fetched.type).toBe('audio/wav');
    expect(fetched.bytes).toStrictEqual([...wav]);
    expect(fetched.hasOpener).toBe(false);
    // Chromium's native audio document can use a video element as its player.
    const playback = await mediaTab.locator('audio, video').evaluate(async (element) => {
        const audio = /** @type {HTMLMediaElement} */ (element);
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, 10_000);
            const settled = () => {
                clearTimeout(timer);
                resolve(void 0);
            };
            audio.addEventListener('loadedmetadata', settled, {once: true});
            audio.addEventListener('error', settled, {once: true});
            audio.load();
        });
        return {readyState: audio.readyState, error: audio.error?.message ?? null, source: audio.currentSrc, preload: audio.preload};
    });
    expect(playback.error).toBeNull();
    expect(playback.readyState, JSON.stringify(playback)).toBeGreaterThanOrEqual(1);
    await mediaTab.close();
    await reopened.close();
});

test('MDX playable embedded video survives a missing primary and unsupported alternate source', async ({page, context, extensionId}) => {
    const title = 'MDict video fallback';
    const extensionBaseUrl = 'chrome-extension://' + extensionId;
    // One 16x16 green VP8 frame generated with FFmpeg, streamed as WebM.
    const webm = [
        'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1Or',
        'hBZUrmtTrIG7TbuMU6uEElTDZ1OsggEI7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmlSrX',
        'sYMPQkBNgIRMYXZmV0GETGF2ZhZUrmvIrgEAAAAAAAA/14EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPj',
        'g4Q7msoA4JCwgRC6gRCagQJVsIRVuYEBElTDZ6xzc6ljwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZw',
        'eB9DtnXB54EAo7yBAACA8AIAnQEqEAAQAABHCIWFiJmEiAICAnWqA/gD+gINTbYA/v1u8//hx9RhQf+HKf/SVLiKqv/SAAA=',
    ].join('');
    const mdx = makeMdictFixture([{
        key: '動画',
        value: '<video src="missing.mp4"><source src="unused.avi"><source src="data:video/webm;base64,' + webm + '">watch clip</video>',
    }], {title});
    const mdd = makeMdictFixture([{key: 'unused.avi', value: Uint8Array.of(1, 2)}], {mdd: true});
    await importFiles(page, extensionBaseUrl, [
        {name: 'Video.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'Video.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await page.goto(extensionBaseUrl + '/search.html');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await assertStoredMedia(page, title, 'mdict-media/embedded/video/000001.webm', Buffer.from(webm, 'base64'));
    await page.locator('#search-textbox').fill('動画');
    await page.locator('#search-button').click();
    const link = page.locator('#dictionary-entries [data-sc-tag="video"]');
    await expect(link).toHaveText('watch clip', {timeout: 30_000});
    const opened = context.waitForEvent('page');
    await link.click();
    const mediaTab = await opened;
    try {
        await mediaTab.waitForURL(/^blob:/u);
        await expect.poll(() => mediaTab.locator('video').evaluate((video) => {
            const player = /** @type {HTMLVideoElement} */ (video);
            return [player.videoWidth, player.videoHeight, player.error?.message ?? null];
        })).toEqual([16, 16, null]);
    } finally {
        await mediaTab.close();
    }
});

test('MDX definition lists and alternate MDD links survive import and Search rendering', async ({page, extensionId}) => {
    const title = 'MDict definition list';
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const png = makeFixturePng([60, 140, 30, 255]);
    const mdx = makeMdictFixture([{
        key: '辞書',
        value: [
            '<title>metadata</title><dl><dt>日本語</dt><dd>dictionary</dd><dd>lexicon</dd></dl>',
            '<section hidden>hidden entry</section><a href="absent.png">unavailable</a>',
            '<video><source src="missing.mp4"><source src="100%%20%E7%8C%AB.mp4">clip</video>',
            '<img src="100%%20%E7%8C%AB.png">',
        ].join(''),
    }], {title, recordBlockSize: 11});
    const video = Buffer.from([1, 2, 3, 4]);
    const mdd = makeMdictFixture([{key: '100% 猫.png', value: png}, {key: '100% 猫.mp4', value: video}], {mdd: true});
    await importFiles(page, extensionBaseUrl, [
        {name: 'senses.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'senses.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await page.goto(`${extensionBaseUrl}/search.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await assertStoredMedia(page, title, 'mdict-media/100% 猫.png', png);
    await assertStoredMedia(page, title, 'mdict-media/100% 猫.mp4', video);
    await page.locator('#search-textbox').fill('辞書');
    await page.locator('#search-button').click();
    const entries = page.locator('#dictionary-entries');
    await expect(entries.locator('[data-sc-tag="dt"]')).toHaveText('日本語', {timeout: 30_000});
    await expect(entries.locator('[data-sc-tag="dd"]')).toHaveText(['dictionary', 'lexicon']);
    await expect(entries).not.toContainText(/metadata|hidden entry/);
    const missing = entries.locator('a.gloss-link').filter({hasText: 'unavailable'});
    await expect(missing).toHaveCount(1);
    await expect(missing).not.toHaveAttribute('href');
    await expect(entries.locator('[data-sc-tag="video"]')).toHaveAttribute('href', '#');
});

test('MDX disabled audio elements omit audio resources but preserve audio fallback and video media', async ({page, context, extensionId}) => {
    test.setTimeout(180_000);
    const title = 'MDict disabled audio element regression';
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const audioBytes = Buffer.from([1, 2, 3, 4]);
    const videoBytes = Buffer.from([5, 6, 7, 8]);
    const mdx = makeMdictFixture([{
        key: 'Media',
        value: '<div><audio src="audio/disabled.wav">audio fallback</audio><video src="video/clip.mp4">video fallback</video></div>',
    }], {title});
    const mdd = makeMdictFixture([
        {key: '\\audio\\disabled.wav', value: audioBytes},
        {key: '\\video\\clip.mp4', value: videoBytes},
    ], {mdd: true, recordBlockSize: 11, keysPerBlock: 1});
    await importFiles(page, extensionBaseUrl, [
        {name: 'disabled-audio.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'disabled-audio.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);

    expect(await api(page, 'getMedia', {targets: [{dictionary: title, path: 'mdict-media/audio/disabled.wav'}]})).toStrictEqual([]);
    await assertStoredMedia(page, title, 'mdict-media/video/clip.mp4', videoBytes);

    const reopened = await context.newPage();
    await page.close();
    await reopened.goto(`${extensionBaseUrl}/search.html`);
    await expect(reopened.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await api(reopened, 'modifySettings', {
        targets: [{
            action: 'set',
            path: 'general.enableWanakana',
            value: false,
            scope: 'profile',
            optionsContext: {depth: 0, url: `${extensionBaseUrl}/search.html`},
        }],
        source: 'mdx-disabled-audio-element-test',
    });
    await reopened.locator('#search-textbox').fill('Media');
    await reopened.locator('#search-button').click();
    const audioFallback = reopened.locator('#dictionary-entries [data-sc-tag="audio"]');
    const videoFallback = reopened.locator('#dictionary-entries [data-sc-tag="video"]');
    await expect(audioFallback).toHaveText('audio fallback', {timeout: 30_000});
    await expect(audioFallback).not.toHaveAttribute('href');
    await expect(videoFallback).toHaveText('video fallback');
    await reopened.close();
});

test('MDX fonts render private glyphs from active local faces and retire them on navigation', async ({page, extensionId}) => {
    const title = 'MDict glyphs';
    const base = 'chrome-extension://' + extensionId;
    // Original single-glyph WOFF fixture. U+E000 is a rectangle with a 1.5em advance.
    const font = Buffer.from('d09GRgABAAAAAAJ4AAoAAAAAAuQAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAABPUy8yAAABYAAAAC0AAABgJOA1hGNtYXAAAAGYAAAAKgAAADQADOBTZ2x5ZgAAAcwAAAAYAAAAGCaLOhBoZWFkAAAA9AAAADYAAAA2M3k8oGhoZWEAAAEsAAAAHAAAACQI/gUXaG10eAAAAZAAAAAIAAAACAfQAABsb2NhAAABxAAAAAYAAAAGAAwAAG1heHAAAAFIAAAAFgAAACAABAAGbmFtZQAAAeQAAAB/AAAA0v3hvUtwb3N0AAACZAAAABQAAAAqcH4DYgABAAAAAQAAqTn3VV8PPPUAAwPoAAAAAOdDfIIAAAAA50N8ggAAAAAF3AK8AAAAAwACAAAAAAAAeJxjYGRgYFb4b8HAwHqHgQFMMjKgAiYAT4oDIXicY2BkYGBgYmBhANEgFhoAAAESAAsAAHicY2BmfsE4gYGVgYWBCCCAxLYHAgaGB0DIrPDfggFIMpxAU67AwAAAIA0GugAAAAH0AAAF3AAAeJxjYGBgYmBgYAZiESDJCKZZGBSANAsQAvkPGP7/h5AKjGB5BgBZigY9AAAAAAAAAAwAAAABAAAAAAXcArwAAwAAMREhEQXcArz9RHicVYpBCoMwEEVfTLDYQheldNWFZ+gJigsP4A1cBBEEIRjIyrN3EmdhZzG8/3jAlR1DPsOt/HwVF1kHW2keyu7U1MVbjGvEvHgrV9z5KFuefJXdqamz7+e0xeDbbk2Dn+IyBjUi6JlJbEQCnpaOVfYgPIlbGMX/N6X4Aaz9GNMAeJxjYGLAD4DyjEzMSfkVAAMmAVQ=', 'base64');
    const mdx = makeMdictFixture([
        {key: '猫', value: '<span class="glyph">&#xe000;</span><span class="inline" style="font-family: Glyphs">&#xe000;</span>'},
        {key: '犬', value: 'plain entry'},
    ], {title});
    const css = [
        // The earlier face becomes active after the later face has already loaded.
        '@media (max-width: 600px) { @font-face {font-family:Glyphs; src:url("../fonts/字.woff"); font-weight:700; size-adjust:50%} }',
        '@font-face {font-family:"Glyphs"; src:url("../fonts/missing.woff2"),url("../fonts/字.woff") format("woff"); font-weight:700; size-adjust:80%}',
        '@media print { @font-face {font-family:Glyphs; src:url("../fonts/字.woff"); font-weight:300} }',
        '@supports (display: unknown-value) { @font-face {font-family:Glyphs; src:url("../fonts/字.woff"); font-weight:400} }',
        '@media screen { @supports (display: grid) { @media (max-width: 600px) { @font-face {font-family:Glyphs; src:url("../fonts/字.woff"); font-weight:500} } } }',
        '@font-face {font-family:Unused; src:url("../fonts/unused.woff")}',
        '.glyph{font:700 20px Glyphs, monospace}',
        '.inline{font-size:20px; font-weight:700}',
    ].join('\n');
    const mdd = makeMdictFixture([
        {key: 'css/theme.css', value: css},
        {key: 'fonts/字.woff', value: font},
        {key: 'fonts/unused.woff', value: font},
    ], {mdd: true});
    await importFiles(page, base, [
        {name: 'font.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'font.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await assertStoredMedia(page, title, 'mdict-media/fonts/字.woff', font);
    await page.goto(base + '/search.html?query=猫');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    const glyphs = page.locator('#dictionary-entries [data-sc-class="glyph"], #dictionary-entries [data-sc-class="inline"]');
    const widths = () => glyphs.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
    // Linux Chromium can round the scaled 24px advance up by 1/64px.
    const scaledWidth = expect.closeTo(24, 1);
    await expect.poll(widths).toEqual([scaledWidth, scaledWidth]);
    const family = await glyphs.first().evaluate((node) => getComputedStyle(node).fontFamily.split(',')[0].trim().replaceAll('"', ''));
    expect(family).not.toBe('Glyphs');
    const weights = () => page.evaluate((name) => [...document.fonts].filter((face) => face.family === name).map((face) => face.weight).sort(), family);
    await page.setViewportSize({width: 500, height: 800});
    await expect.poll(weights).toEqual(['500', '700', '700']);
    await expect.poll(widths).toEqual([scaledWidth, scaledWidth]);
    await page.setViewportSize({width: 900, height: 800});
    await expect.poll(weights).toEqual(['700']);
    await page.locator('#search-textbox').fill('犬');
    await page.locator('#search-button').click();
    await expect(page.locator('#dictionary-entries')).toContainText('plain entry');
    await expect.poll(() => page.evaluate((name) => [...document.fonts].some((face) => face.family === name), family)).toBe(false);
});

test('MDX stylesheet media preserves special filename identities after import and reopening', async ({page, context, extensionId}) => {
    test.setTimeout(180_000);
    const title = 'MDict CSS filename regression';
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const assets = [
        'slash%2Fname.png',
        'backslash%5Cname.png',
        'literal%20name.png',
        'double%252Fname.png',
        'bad%ZZname.png',
        'hash#name.png',
        'query?name.png',
        'literal name.png',
    ].map((name, index) => ({name, bytes: makeFixturePng([index * 30, 255 - index * 30, 100, 255])}));
    const mdx = makeMdictFixture([{
        key: 'Media',
        value: assets.map((_asset, index) => `<span class="media${index}">media ${index}</span>`).join(''),
    }], {title});
    const stylesheet = assets.map(({name}, index) => (
        `.media${index}{background-image:url("images/${encodeURIComponent(name)}")}`
    )).join('\n');
    const mdd = makeMdictFixture([
        {key: '\\styles\\theme.css', value: stylesheet},
        ...assets.map(({name, bytes}) => ({key: `\\styles\\images\\${name}`, value: bytes})),
    ], {mdd: true, recordBlockSize: 11, keysPerBlock: 1});
    await importFiles(page, extensionBaseUrl, [
        {name: 'filenames.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'filenames.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    for (const {name, bytes} of assets) {
        await assertStoredMedia(page, title, `mdict-media/styles/images/${name}`, bytes);
    }
    await api(page, 'modifySettings', {
        targets: [{
            action: 'set',
            path: 'general.enableWanakana',
            value: false,
            scope: 'profile',
            optionsContext: {depth: 0, url: `${extensionBaseUrl}/search.html`},
        }],
        source: 'test',
    });
    /**
     * @param {import('@playwright/test').Page} searchPage
     * @returns {Promise<void>}
     */
    const assertRenderedMedia = async (searchPage) => {
        await searchPage.goto(`${extensionBaseUrl}/search.html`);
        await expect(searchPage.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
        await expect(searchPage.locator('#wanakana-enable')).not.toBeChecked();
        await searchPage.locator('#search-textbox').fill('Media');
        await searchPage.locator('#search-button').click();
        await expect(searchPage.locator('#dictionary-entries')).toContainText('media 0', {timeout: 30_000});
        for (const [index, {bytes}] of assets.entries()) {
            const target = searchPage.locator(`[data-sc-class~="media${index}"]`).first();
            await expect(async () => {
                const background = await target.evaluate((element) => getComputedStyle(element).backgroundImage);
                const match = /^url\("(blob:[^"]+)"\)$/u.exec(background);
                expect(match).not.toBeNull();
                const renderedBytes = await searchPage.evaluate(async (url) => (
                    [...new Uint8Array(await (await fetch(url)).arrayBuffer())]
                ), match?.[1] ?? '');
                expect(renderedBytes).toStrictEqual([...bytes]);
            }).toPass({timeout: 30_000});
        }
    };
    await assertRenderedMedia(page);
    const reopened = await context.newPage();
    await page.close();
    await assertRenderedMedia(reopened);
    await reopened.close();
});

test('MDX CSS releases unused images and restores them on Back without dropping shared images', async ({page, extensionId}) => {
    const title = 'MDict CSS navigation';
    const base = `chrome-extension://${extensionId}`;
    const mdx = makeMdictFixture([
        {key: '猫', value: '<span class="shared">shared</span><span class="cat">cat</span>'},
        {key: '犬', value: '<span class="shared">shared</span><span class="dog">dog</span>'},
        {key: '鳥', value: '<span>bird</span>'},
    ], {title});
    const mdd = makeMdictFixture([
        {key: 'theme.css', value: '.shared{background:url(shared.png)}.cat{background:url(cat.png)}.dog{background:image-set("one.png" 1x,"two.png" 2x)}'},
        ...['shared', 'cat', 'one', 'two'].map((name, index) => ({key: `${name}.png`, value: makeFixturePng([index * 40, 0, 0, 255])})),
    ], {mdd: true});
    await importFiles(page, base, [
        {name: 'History.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'History.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await page.goto(base + '/search.html');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    /** @param {string} query */
    const search = async (query) => {
        await page.evaluate((text) => {
            window.dispatchEvent(new CustomEvent('manabitan-e2e-trigger-search', {detail: {query: text}}));
        }, query);
    };
    /**
     * @param {string} name
     * @returns {Promise<string[]>}
     */
    const backgrounds = async (name) => page.locator(`#dictionary-entries [data-sc-class~="${name}"]`).first().evaluate((element) => (
        [...getComputedStyle(element).backgroundImage.matchAll(/url\("(blob:[^"]+)"\)/gu)].map((match) => match[1])
    ));
    /**
     * @param {string[]} urls
     * @returns {Promise<boolean[]>}
     */
    const available = async (urls) => page.evaluate(async (values) => Promise.all(values.map(async (value) => {
        try {
            return (await fetch(value)).ok;
        } catch {
            return false;
        }
    })), urls);
    await search('猫');
    await expect.poll(() => backgrounds('cat')).toHaveLength(1);
    const cat = await backgrounds('cat');
    const shared = await backgrounds('shared');
    expect(shared).toHaveLength(1);
    await search('犬');
    await expect(page.locator('#dictionary-entries')).toContainText('dog');
    await expect.poll(() => available([...cat, ...shared])).toEqual([false, true]);
    expect(await backgrounds('shared')).toEqual(shared);
    await expect.poll(() => backgrounds('dog')).toHaveLength(2);
    const dog = await backgrounds('dog');
    expect(await available(dog)).toEqual([true, true]);
    await search('鳥');
    await expect(page.locator('#dictionary-entries')).toContainText('bird');
    await expect.poll(() => available([...dog, ...shared])).toEqual([false, false, false]);
    await page.evaluate(() => history.back());
    await expect.poll(() => backgrounds('dog')).toHaveLength(2);
    expect(await available(await backgrounds('dog'))).toEqual([true, true]);
    await page.evaluate(() => history.back());
    await expect.poll(() => backgrounds('cat')).toHaveLength(1);
    const restored = await backgrounds('cat');
    expect(await available(restored)).toEqual([true]);
    await page.locator('#clear-button').click();
    await expect.poll(() => available(restored)).toEqual([false]);
});

test('MDX image-only styles follow viewport changes without losing temporarily hidden inline images', async ({page, extensionId}) => {
    const title = 'MDict responsive images';
    const base = 'chrome-extension://' + extensionId;
    const mdx = makeMdictFixture([{
        key: '猫',
        value: '<span class="art">art</span><span class="icon" style="background:url(icon.png)">icon</span>',
    }], {title});
    const theme = [
        '.art{background:url(wide.png)}',
        '@supports (display:grid) { @media (max-width:600px) {',
        '.art{background:url(narrow.png)} .icon{background:none !important}',
        '} }',
    ].join('\n');
    const wide = makeFixturePng([193, 43, 25, 255]);
    const narrow = makeFixturePng([32, 174, 69, 255]);
    const icon = makeFixturePng([59, 79, 229, 255]);
    const mdd = makeMdictFixture([
        {key: 'theme.css', value: theme},
        {key: 'wide.png', value: wide},
        {key: 'narrow.png', value: narrow},
        {key: 'icon.png', value: icon},
    ], {mdd: true});
    await importFiles(page, base, [
        {name: 'Art.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'Art.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await page.setViewportSize({width: 900, height: 800});
    await page.goto(base + '/search.html?query=猫');
    /**
     * @param {string} name
     * @returns {Promise<number[]|null>}
     */
    const readImage = (name) => page.locator(`#dictionary-entries [data-sc-class~="${name}"]`).evaluate(async (node) => {
        const match = /^url\("(blob:[^"]+)"\)$/u.exec(getComputedStyle(node).backgroundImage);
        if (!match) { return null; }
        return [...new Uint8Array(await (await fetch(match[1])).arrayBuffer())];
    });
    await expect.poll(() => readImage('art')).toEqual([...wide]);
    await expect.poll(() => readImage('icon')).toEqual([...icon]);
    await page.setViewportSize({width: 500, height: 800});
    await expect.poll(() => readImage('art')).toEqual([...narrow]);
    expect(await readImage('icon')).toBeNull();
    await page.setViewportSize({width: 900, height: 800});
    await expect.poll(() => readImage('art')).toEqual([...wide]);
    await expect.poll(() => readImage('icon')).toEqual([...icon]);
    const iconUrl = await page.locator('#dictionary-entries [data-sc-class~="icon"]').evaluate((node) => (
        /^url\("(blob:[^"]+)"\)$/u.exec(getComputedStyle(node).backgroundImage)?.[1] ?? ''
    ));
    expect(iconUrl).toMatch(/^blob:/u);
    await page.locator('#clear-button').click();
    await expect.poll(() => page.evaluate(async (url) => {
        try {
            return (await fetch(url)).ok;
        } catch {
            return false;
        }
    }, iconUrl)).toBe(false);
});

test('MDX illustrations respond to disclosure, keyboard focus and hover without a new lookup', async ({page, extensionId}) => {
    const title = 'Interactive MDict illustrations';
    const base = 'chrome-extension://' + extensionId;
    const mdx = makeMdictFixture([{
        key: '猫',
        value: '<details><summary>examples</summary><span>example</span></details><span class="hint">hint</span>',
    }], {title});
    const theme = [
        'details[open] summary {background:url(open.png)}',
        'details:focus-within summary::before {content:"";background:url(focus.png)}',
        '.hint:hover {background:url(hover.png)}',
    ].join('\n');
    const open = makeFixturePng([193, 43, 25, 255]);
    const focus = makeFixturePng([32, 174, 69, 255]);
    const hover = makeFixturePng([59, 79, 229, 255]);
    const mdd = makeMdictFixture([
        {key: 'theme.css', value: theme},
        {key: 'open.png', value: open},
        {key: 'focus.png', value: focus},
        {key: 'hover.png', value: hover},
    ], {mdd: true});
    await importFiles(page, base, [
        {name: 'Examples.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'Examples.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await page.goto(base + '/search.html?query=猫');
    const details = page.locator('#dictionary-entries details');
    const summary = details.locator('summary');
    const hint = page.locator('#dictionary-entries [data-sc-class="hint"]');
    await expect(summary).toBeVisible();
    /**
     * @param {import('@playwright/test').Locator} element
     * @param {Uint8Array} expected
     * @param {string|null} [pseudo]
     * @returns {Promise<string>}
     */
    const image = async (element, expected, pseudo = null) => {
        const url = () => element.evaluate((node, part) => (
            /^url\("(blob:[^"]+)"\)$/u.exec(getComputedStyle(node, part).backgroundImage)?.[1] ?? ''
        ), pseudo);
        await expect.poll(url).toMatch(/^blob:/u);
        const value = await url();
        expect(await page.evaluate(async (src) => [...new Uint8Array(await (await fetch(src)).arrayBuffer())], value)).toEqual([...expected]);
        return value;
    };
    /**
     * @param {string} url
     * @returns {Promise<void>}
     */
    const expectReleased = async (url) => {
        await expect.poll(() => page.evaluate(async (src) => {
            try {
                return (await fetch(src)).ok;
            } catch {
                return false;
            }
        }, url)).toBe(false);
    };
    await details.evaluate((node) => node.setAttribute('open', ''));
    const opened = await image(summary, open);
    await summary.focus();
    const focused = await image(summary, focus, '::before');
    await hint.hover();
    const hovered = await image(hint, hover);
    await page.mouse.move(1, 1);
    await expectReleased(hovered);
    await page.keyboard.press('Tab');
    await expectReleased(focused);
    expect(await image(summary, open)).toBe(opened);
    await details.evaluate((node) => node.removeAttribute('open'));
    await expectReleased(opened);
    await summary.press('Enter');
    expect(await image(summary, open)).not.toBe(opened);
});

test('MDX bare tags and ID-only elements retain stylesheet rules and CSS media after reopening', async ({page, context, extensionId}) => {
    test.setTimeout(180_000);
    const title = 'MDict bare tag regression';
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const png = makeFixturePng([12, 34, 56, 255]);
    const mdx = makeMdictFixture([{
        key: '\u732b',
        value: '<p>paragraph <em>emphasis</em></p><span>bare image</span><div id="hero">ID image</div><img src="styles/icon.png">',
    }], {title});
    const mdd = makeMdictFixture([
        {key: '\\styles\\theme.css', value: 'p{color:rgb(12,34,56)} em{color:rgb(65,43,21)} span,#hero{background-image:url(icon.png)} img{border:3px solid rgb(12,34,56)}'},
        {key: '\\styles\\icon.png', value: png},
    ], {mdd: true, recordBlockSize: 11, keysPerBlock: 1});
    await importFiles(page, extensionBaseUrl, [
        {name: 'bare-tags.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'bare-tags.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await assertStoredMedia(page, title, 'mdict-media/styles/icon.png', png);
    /**
     * @param {import('@playwright/test').Page} searchPage
     * @returns {Promise<void>}
     */
    const assertRendered = async (searchPage) => {
        await searchPage.goto(`${extensionBaseUrl}/search.html`);
        await expect(searchPage.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
        await searchPage.locator('#search-textbox').fill('\u732b');
        await searchPage.locator('#search-button').click();
        await expect(searchPage.locator('#dictionary-entries [data-sc-tag="p"]')).toHaveCSS('color', 'rgb(12, 34, 56)', {timeout: 30_000});
        await expect(searchPage.locator('#dictionary-entries [data-sc-tag="em"]')).toHaveCSS('color', 'rgb(65, 43, 21)');
        await expect(searchPage.locator('#dictionary-entries [data-sc-tag="img"]')).toHaveCSS('border-top-width', '3px');
        for (const selector of ['[data-sc-tag="span"]', '[data-sc-id="hero"]']) {
            const target = searchPage.locator(`#dictionary-entries ${selector}`);
            await expect(target).not.toHaveAttribute('data-sc-class');
            await expect(async () => {
                const background = await target.evaluate((element) => getComputedStyle(element).backgroundImage);
                const match = /^url\("(blob:[^"]+)"\)$/u.exec(background);
                expect(match).not.toBeNull();
                const bytes = await searchPage.evaluate(async (url) => (
                    [...new Uint8Array(await (await fetch(url)).arrayBuffer())]
                ), match?.[1] ?? '');
                expect(bytes).toStrictEqual([...png]);
            }).toPass({timeout: 30_000});
        }
    };
    await assertRendered(page);
    const reopened = await context.newPage();
    await page.close();
    await assertRendered(reopened);
    await reopened.close();
});

test('MDX imports every key from many small blocks and retains boundary lookups after reload', async ({page, extensionId}) => {
    test.setTimeout(180_000);
    const title = 'MDict many-key-block regression';
    const entries = Array.from({length: 4096}, (_, index) => ({
        key: `\u9805\u76ee${String(index).padStart(4, '0')}`,
        value: `complete definition ${index}`,
    }));
    const {bytes} = makeMdictFixture(entries, {title, keysPerBlock: 4, recordBlockSize: 32768});
    await importFiles(page, `chrome-extension://${extensionId}`, [
        {name: 'many-key-blocks.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(bytes)},
    ], title);
    const counts = /** @type {import('dictionary-database').DictionaryCounts} */ (await api(page, 'getDictionaryCounts', {
        dictionaryNames: [title], getTotal: false,
    }));
    expect(counts.counts).toHaveLength(1);
    expect(counts.counts[0].terms).toBe(entries.length);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    for (const index of [0, 3, 4, entries.length - 1]) {
        const entry = entries[index];
        await expect(async () => {
            expect(JSON.stringify(await lookup(page, entry.key))).toContain(entry.value);
        }).toPass({timeout: 30_000});
    }
});

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} extension
 * @param {string} url
 */
async function stageDictionaryUrl(page, extension, url) {
    await page.goto(`${extension}/settings.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('#advanced-checkbox').evaluate((/** @type {HTMLInputElement} */ input) => {
        if (!input.checked) { input.click(); }
    });
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
    await page.locator('#dictionary-import-url-text').fill(url);
    await page.locator('#dictionary-import-url-button').click();
}

test('a ZIP URL redirected to MDX imports text notes and opens them as plain text', async ({page, context, extensionId}) => {
    test.setTimeout(120_000);
    const title = 'MDict text notes';
    const book = 'Book%FF%20%E7%8C%AB.mdx';
    const companion = 'Book%25FF%20%E7%8C%AB.mdd';
    const mdx = makeMdictFixture([{
        key: '注釈',
        value: [
            '<a href="data:text/plain;charset=utf-8,Reading%20%E7%8C%AB">inline note</a>',
            '<a href="data:text/plain;name=&quot;a;charset=windows-1252;b&quot;;charset=Shift_JIS;base64,lEw=">legacy note</a>',
            '<a href="notes.TXT">file note</a>',
        ].join(''),
    }], {title});
    const note = '猫の読み <b>ねこ</b>';
    const mdd = makeMdictFixture([{key: 'notes.TXT', value: new TextEncoder().encode(note)}], {mdd: true});
    /** @type {string[]} */
    const requests = [];
    const extension = 'chrome-extension://' + extensionId;
    const server = createServer((request, response) => {
        const path = request.url ?? '';
        requests.push(path);
        response.setHeader('Access-Control-Allow-Origin', '*');
        switch (path) {
            case '/latest.zip':
                response.writeHead(302, {location: '/sets/' + book});
                response.end();
                break;
            case '/sets/':
                response.writeHead(200, {'Content-Type': 'text/html'});
                response.end('<a href="' + book + '">MDX</a><a href="' + companion + '">MDD</a>');
                break;
            case '/sets/' + book:
                response.end(mdx.bytes);
                break;
            case '/sets/' + companion:
                response.end(mdd.bytes);
                break;
            default:
                response.writeHead(404);
                response.end();
        }
    });
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve(void 0));
        });
        const address = server.address();
        if (!address || typeof address === 'string') { throw new Error('Missing dictionary server address'); }
        await stageDictionaryUrl(page, extension, 'http://127.0.0.1:' + address.port + '/latest.zip');
        await expect(page.locator('.dictionary-import-source')).toContainText('1 matching MDD file', {timeout: 30_000});
        expect(requests).toEqual(['/latest.zip', '/sets/' + book, '/sets/', '/sets/' + companion]);
    } finally {
        await new Promise((resolve) => { server.close(resolve); });
    }
    await page.locator('#dictionary-import-confirm-button').click();
    await expect(page.locator('#dictionaries')).toHaveText('Dictionaries (1 installed, 1 enabled)', {timeout: 60_000});
    await page.goto(extension + '/search.html?query=注釈');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    for (const [label, expected] of [['inline note', 'Reading 猫'], ['legacy note', '猫'], ['file note', note]]) {
        const opened = context.waitForEvent('page');
        await page.locator('#dictionary-entries a.gloss-link').filter({hasText: label}).click();
        const tab = await opened;
        try {
            await tab.waitForURL(/^blob:/u);
            await expect(tab.locator('body')).toHaveText(expected);
            expect(await tab.evaluate(() => document.contentType)).toBe('text/plain');
        } finally {
            await tab.close();
        }
    }
});

test('explicit MDX URL retains companion images and fallback text through alias lookup', async ({page, extensionId}) => {
    test.setTimeout(120_000);
    const title = 'MDict URL selection';
    const base = 'https://example.test/sets/';
    const url = base + 'Book.mdx?download=1';
    const png = makeFixturePng([70, 110, 230, 255]);
    const mdx = makeMdictFixture([
        {key: '猫', value: '<img src="cat.png"><img src="zero.png" alt="caption for missing image">'},
        {key: 'ねこ', value: '@@@LINK=猫'},
    ], {title});
    const mdd = makeMdictFixture([
        {key: 'cat.png', value: png},
        {key: 'zero.png', value: new Uint8Array(0)},
    ], {mdd: true});
    /** @type {string[]} */
    const requests = [];
    await page.route(base + '**', async (route) => {
        const link = route.request().url();
        requests.push(link);
        if (link === base) {
            await route.fulfill({contentType: 'text/html', body: '<a href="Book.mdx">preview</a><a href="Book.mdx?download=1#book">download</a><a href="Book.mdd">images</a>'});
        } else if (link === url || link === base + 'Book.mdd') {
            await route.fulfill({body: Buffer.from(link === url ? mdx.bytes : mdd.bytes)});
        } else {
            await route.fulfill({status: 404});
        }
    });
    const extension = `chrome-extension://${extensionId}`;
    await stageDictionaryUrl(page, extension, url);
    await expect(page.locator('.dictionary-import-source')).toContainText('1 matching MDD file');
    expect(requests).toEqual([url, base, base + 'Book.mdd']);
    await page.locator('#dictionary-import-confirm-button').click();
    await expect(page.locator('#dictionaries')).toHaveText('Dictionaries (1 installed, 1 enabled)', {timeout: 60_000});
    await page.goto(`${extension}/search.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await assertStoredMedia(page, title, 'mdict-media/cat.png', png);
    await page.locator('#search-textbox').fill('ねこ');
    await page.locator('#search-button').click();
    await expect(page.locator('#dictionary-entries')).toContainText('caption for missing image', {timeout: 30_000});
    await expect(page.locator('#dictionary-entries canvas.gloss-image')).toHaveCount(1);
});

test('MDX native cross-block import preserves aliases, senses and media through reload and reimport', async ({page, context, extensionId}) => {
    test.setTimeout(180_000);
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const title = 'Native MDict browser regression';
    const red = makeFixturePng([255, 0, 0, 255]);
    const blue = makeFixturePng([0, 0, 255, 255]);
    const green = makeFixturePng([0, 255, 0, 255]);
    const mdx = makeMdictFixture([
        {key: '猫', value: `<div class="native-sense">first complete native definition 🐈<span class="native-inline" style="background-image:url(styles/images/green.png)">inline media</span><img src="data:image/png;base64,${Buffer.from(red).toString('base64')}"></div>`},
        {key: '猫', value: '<div>second independent native sense</div>'},
        {key: 'ねこ', value: '@@@LINK=猫'},
        {key: '別名', value: '@@@LINK=ねこ'},
        {key: '青', value: `<div>blue entry<img src="data:image/png;base64,${Buffer.from(blue).toString('base64')}"></div>`},
        {key: '緑', value: '<div>green MDD entry<img src="styles/images/green.png"></div>'},
        {key: 'Source', value: '<div>MDD embedded-name collision<img src="embedded/image/000001.png"></div>'},
    ], {title, recordBlockSize: 7, keysPerBlock: 1, headerQuote: "'", spacedHeaderAttributes: true});
    const mdd = makeMdictFixture([
        {key: '\\styles\\theme.css', value: '.native-sense { color: rgb(12, 34, 56); background-image: url(images/green.png); }'},
        {key: '\\styles\\images\\green.png', value: green},
        {key: '\\embedded\\image\\000001.png', value: green},
    ], {mdd: true, recordBlockSize: 11, keysPerBlock: 1, headerQuote: "'", spacedHeaderAttributes: true});
    const files = [
        {name: 'native.MDX', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'native.MDD', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ];
    await importFiles(page, extensionBaseUrl, files, title);
    for (const query of ['猫', 'ねこ', '別名']) {
        await expect(async () => {
            const serialized = JSON.stringify(await lookup(page, query));
            expect(serialized).toContain('first complete native definition 🐈');
            expect(serialized).toContain('second independent native sense');
        }).toPass({timeout: 30_000});
    }
    const redPaths = imagePaths(await lookup(page, '猫'));
    const bluePaths = imagePaths(await lookup(page, '青'));
    const sourcePaths = imagePaths(await lookup(page, 'Source'));
    expect(redPaths).toHaveLength(1);
    expect(bluePaths).toHaveLength(1);
    expect(sourcePaths).toStrictEqual(['mdict-media/embedded/image/000001.png']);
    expect(redPaths[0]).not.toBe(bluePaths[0]);
    expect(redPaths[0]).not.toBe(sourcePaths[0]);
    expect(bluePaths[0]).not.toBe(sourcePaths[0]);
    await assertStoredMedia(page, title, redPaths[0], red);
    await assertStoredMedia(page, title, bluePaths[0], blue);
    await assertStoredMedia(page, title, sourcePaths[0], green);
    await assertStoredMedia(page, title, 'mdict-media/styles/images/green.png', green);

    await page.goto(`${extensionBaseUrl}/search.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('#search-textbox').fill('別名');
    await page.locator('#search-button').click();
    const entries = page.locator('#dictionary-entries');
    await expect(entries).toContainText('first complete native definition 🐈', {timeout: 30_000});
    await expect(entries).toContainText('second independent native sense');
    const nativeSense = entries.locator('[data-sc-class~="native-sense"]').first();
    await expect(nativeSense).toHaveCSS('color', 'rgb(12, 34, 56)');
    for (const target of [
        nativeSense,
        entries.locator('[data-sc-class~="native-inline"]').first(),
    ]) {
        await expect(async () => {
            const backgroundImage = await target.evaluate((element) => getComputedStyle(element).backgroundImage);
            expect(backgroundImage).toMatch(/^url\("blob:/u);
            const match = /^url\("([^"]+)"\)$/u.exec(backgroundImage);
            expect(match).not.toBeNull();
            const bytes = await page.evaluate(async (url) => {
                return [...new Uint8Array(await (await fetch(url)).arrayBuffer())];
            }, match?.[1] ?? '');
            expect(bytes).toStrictEqual([...green]);
        }).toPass({timeout: 30_000});
    }
    await expect(entries.locator('.gloss-image').first()).toBeVisible();

    // A new document must retrieve committed data, not the converter's in-memory map.
    const reopened = await context.newPage();
    await page.close();
    await reopened.goto(`${extensionBaseUrl}/search.html`);
    await expect(reopened.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    expect(JSON.stringify(await lookup(reopened, '別名'))).toContain('second independent native sense');
    await assertStoredMedia(reopened, title, redPaths[0], red);
    await assertStoredMedia(reopened, title, sourcePaths[0], green);
    await api(reopened, 'deleteDictionaryByTitle', {dictionaryTitle: title});
    expect(await api(reopened, 'getDictionaryInfo')).toStrictEqual([]);
    expect(JSON.stringify(await lookup(reopened, '別名'))).not.toContain('second independent native sense');
    await importFiles(reopened, extensionBaseUrl, files, title);
    expect(JSON.stringify(await lookup(reopened, '別名'))).toContain('second independent native sense');
    await assertStoredMedia(reopened, title, 'mdict-media/styles/images/green.png', green);
    await assertStoredMedia(reopened, title, redPaths[0], red);
    await assertStoredMedia(reopened, title, sourcePaths[0], green);
    await reopened.close();
});


test('MDX inline styles preserve functional roots, cascade and pseudo-elements without affecting a homograph', async ({page, extensionId}) => {
    test.setTimeout(90_000);
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const fixture = makeInlineStyleScopeFixture();
    await importFiles(page, extensionBaseUrl, [
        {name: 'inline-scope.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(fixture.bytes)},
    ], INLINE_STYLE_SCOPE_TITLE);
    await page.goto(`${extensionBaseUrl}/search.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('#search-textbox').fill('猫');
    await page.locator('#search-button').click();
    const entries = page.locator('#dictionary-entries');
    await expect(entries).toContainText('functional root', {timeout: 30_000});
    await expect(entries).toContainText('unscoped entry');
    const senses = entries.locator('[data-sc-class~="document"]');
    await expect(senses.first()).toHaveCSS('color', 'rgb(31, 42, 53)');
    await expect(senses.first()).toHaveCSS('border-bottom-width', '2px');
    await expect(senses.first()).toHaveCSS('font-weight', '700');
    await expect(senses.nth(1)).toHaveCSS('color', 'rgb(43, 54, 65)');
    await expect(entries.locator('[data-sc-class~="functional"]').first()).toHaveCSS('color', 'rgb(11, 22, 33)');
    await expect(entries.locator('[data-sc-class~="where-root"]').first()).toHaveCSS('color', 'rgb(22, 33, 44)');
    await expect(entries.locator('[data-sc-class~="cascade"]').first()).toHaveCSS('color', 'rgb(33, 44, 55)');
    await expect(entries.locator('[data-sc-class~="nested"]').first()).toHaveCSS('font-weight', '700');
    await expect(entries.locator('[title="two  gaps"]').first()).toHaveCSS('color', 'rgb(12, 34, 56)');
    await expect(entries.locator('[title="two  gaps"]').first()).toHaveCSS('font-weight', '700');
    await expect(entries.locator('[title="tab\tgap"]').first()).toHaveCSS('color', 'rgb(23, 45, 67)');
    const scoped = entries.locator('[data-sc-class~="shared"]:not([data-sc-class~="outside"])').first();
    const outside = entries.locator('[data-sc-class~="outside"]').first();
    await expect(scoped).toHaveCSS('border-top-width', '3px');
    await expect(outside).toHaveCSS('border-top-width', '0px');
    await expect.poll(() => scoped.evaluate((node) => getComputedStyle(node, '::before').content)).toBe('"scoped"');
    await expect.poll(() => scoped.evaluate((node) => getComputedStyle(node, '::after').content)).toBe('"legacy"');
    await expect.poll(() => outside.evaluate((node) => getComputedStyle(node, '::before').content)).toBe('none');
});

test('MDX important inline illustrations and link colors survive competing stylesheet rules', async ({page, extensionId}) => {
    const title = 'MDict inline priority';
    const base = 'chrome-extension://' + extensionId;
    const value = [
        '<span class="art" style="background-image:url(icon.png) !important; background-image:none">illustration</span>',
        '<a class="cross" href="entry://犬" style="color:#123456 !IMPORTANT; color:blue">see dog</a>',
    ].join('');
    const mdx = makeMdictFixture([{key: '猫', value}, {key: '犬', value: 'dog definition'}], {title});
    const png = makeFixturePng([44, 78, 112, 255]);
    const mdd = makeMdictFixture([
        {key: 'icon.png', value: png},
        {key: 'theme.css', value: '.art{background-image:none!important} .cross{color:red!important}'},
    ], {mdd: true});
    await importFiles(page, base, [
        {name: 'Priority.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'Priority.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ], title);
    await page.goto(base + '/search.html?query=猫');
    const entries = page.locator('#dictionary-entries');
    const illustration = entries.getByText('illustration', {exact: true});
    const link = entries.locator('a.gloss-link');
    await expect(illustration).toHaveCSS('background-image', /^url\("blob:/u);
    const bytes = await illustration.evaluate(async (node) => {
        const url = getComputedStyle(node).backgroundImage.slice(5, -2);
        return [...new Uint8Array(await (await fetch(url)).arrayBuffer())];
    });
    expect(bytes).toEqual([...png]);
    await expect(link).toHaveCSS('color', 'rgb(18, 52, 86)');
    await link.click();
    await expect(entries).toContainText('dog definition');
    await page.goBack();
    await expect(illustration).toHaveCSS('background-image', /^url\("blob:/u);
});
