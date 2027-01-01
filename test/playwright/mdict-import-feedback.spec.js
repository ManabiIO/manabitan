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
import {makeFixturePng, makeMdictFixture} from '../util/mdict-binary-fixture.js';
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

test('MDX numeric sets retain resource precedence and show conversion notes separately', async ({page, extensionId}) => {
    test.setTimeout(180_000);
    const title = 'Numeric MDict integration';
    const red = makeFixturePng([255, 0, 0, 255]);
    const blue = makeFixturePng([0, 0, 255, 255]);
    const mdx = makeMdictFixture([
        {key: 'cat', value: '<div>A complete definition<img src="shared.png"><img src="missing.png"></div>'},
        {key: 'orphan', value: '@@@LINK=absent'},
    ], {title, recordBlockSize: 7});
    const base = makeMdictFixture([{key: 'shared.png', value: red}], {mdd: true, recordBlockSize: 7});
    const volume = makeMdictFixture([{key: 'shared.png', value: blue}], {mdd: true, recordBlockSize: 7});
    await page.goto(`chrome-extension://${extensionId}/settings.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
    await expect(page.locator('#mdict-import-summary')).toContainText('Dictionary audio is not enabled');
    await expect(page.locator('#dictionary-import-modal a[href="/mdict.html"]')).toBeVisible();
    for (const width of [390, 320]) {
        await page.setViewportSize({width, height: 844});
        expect(await page.locator('.dictionary-import-scroll-body').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        const footer = page.locator('#dictionary-import-modal .modal-footer');
        await expect(footer).toBeVisible();
    }

    // Put the numbered resource first: selection order must not decide ownership.
    await page.locator('#dictionary-import-file-input').setInputFiles([
        {name: 'Book.2024.1.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(volume.bytes)},
        {name: 'Book.2024.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'Book.2024.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(base.bytes)},
    ]);
    await expect(page.locator('#dictionary-import-modal')).toBeHidden({timeout: 30_000});
    await expect(async () => {
        const info = /** @type {Array<{title: string}>} */ (await api(page, 'getDictionaryInfo'));
        expect(info.map((item) => item.title)).toStrictEqual([title]);
    }).toPass({timeout: 60_000});
    await expect(page.locator('id=dictionaries')).toHaveText('Dictionaries (1 installed, 1 enabled)', {timeout: 30_000});
    const notes = page.locator('#dictionaries-modal .mdict-import-warnings');
    await expect(notes).toBeVisible();
    await expect(notes).toHaveAttribute('role', 'status');
    await expect(notes).toContainText('Book.2024.mdx');
    await expect(notes).toContainText('1 redirect alias could not be resolved');
    await expect(notes).toContainText('1 referenced resource was not included');
    const lookup = await api(page, 'termsFind', {
        text: 'cat',
        details: {matchType: 'exact', deinflect: false, primaryReading: ''},
        optionsContext: {depth: 0, url: page.url()},
    });
    expect(JSON.stringify(lookup)).toContain('A complete definition');
    expect(JSON.stringify(lookup)).not.toContain('missing.png');
    await expect(notes).toContainText('Installation status is shown separately');
    await expect(page.locator('#dictionary-error')).toBeHidden();
    const media = /** @type {Array<{content: string}>} */ (await api(page, 'getMedia', {
        targets: [{dictionary: title, path: 'mdict-media/shared.png'}],
    }));
    expect(media).toHaveLength(1);
    expect(Buffer.from(media[0].content, 'base64')).toStrictEqual(Buffer.from(red));
    // Rejected selections never reach the worker but still start a new attempt.
    await page.locator('#dictionary-import-button').click();
    await page.locator('#dictionary-import-file-input').setInputFiles([
        {name: 'Unpaired.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(base.bytes)},
    ]);
    await expect(page.locator('#dictionary-error')).toContainText('Unpaired.mdd');
    await expect(page.locator('.mdict-import-warnings')).toHaveText(['', '']);
    await expect(page.locator('.mdict-import-warnings:not([hidden])')).toHaveCount(0);
    // A clean new session clears errors without deleting the first dictionary.
    const cleanTitle = 'Clean MDict integration';
    const clean = makeMdictFixture([{key: 'dog', value: 'A dog'}], {title: cleanTitle});
    await page.locator('#dictionary-import-button').click();
    await page.locator('#dictionary-import-file-input').setInputFiles([
        {name: 'Clean.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(clean.bytes)},
    ]);
    await expect(async () => {
        const info = /** @type {Array<{title: string}>} */ (await api(page, 'getDictionaryInfo'));
        expect(info.map((item) => item.title).sort()).toStrictEqual([title, cleanTitle].sort());
    }).toPass({timeout: 60_000});
    await expect(notes).toBeHidden();
    await expect(notes).toHaveText('');
    await expect(page.locator('#dictionary-error')).toBeHidden();
});

test('MDX conversion errors identify each bad file and keep valid dictionaries in the same batch', async ({page, context, extensionId}) => {
    test.setTimeout(120_000);
    const title = 'Valid middle dictionary';
    const valid = makeMdictFixture([{key: '犬', value: 'middle dictionary definition'}], {title});
    const broken = Buffer.from(valid.bytes.slice(0, 8));
    const base = 'chrome-extension://' + extensionId;
    const search = await context.newPage();
    await search.goto(base + '/search.html');
    const warning = search.locator('#no-dictionaries');
    await expect(warning).toBeVisible({timeout: 30_000});
    await page.goto(base + '/settings.html');
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
    await page.locator('#dictionary-import-file-input').setInputFiles([
        {name: 'First.mdx', mimeType: 'application/octet-stream', buffer: broken},
        {name: 'Middle.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(valid.bytes)},
        {name: 'Last.mdx', mimeType: 'application/octet-stream', buffer: broken},
    ]);
    const errors = page.locator('#dictionary-error');
    await expect(errors).toBeVisible({timeout: 30_000});
    await expect(errors).toContainText('First.mdx');
    await expect(errors).toContainText('Last.mdx');
    await expect(page.locator('#dictionary-import-button')).toBeEnabled();
    await expect(page.locator('#dictionaries')).toContainText('1 installed, 1 enabled');
    await expect(warning).toBeHidden();
    // An open Search page must follow Settings even before the first query.
    for (const enabled of [false, true]) {
        await page.locator('#dictionary-list .dictionary-enabled').evaluate((/** @type {HTMLInputElement} */ input) => input.click());
        await expect(page.locator('#dictionary-enabled-count')).toHaveText(enabled ? '1' : '0');
        await expect(warning).toBeVisible({visible: !enabled});
    }
    await search.locator('#search-textbox').fill('犬');
    await expect(search.locator('#dictionary-entries')).toContainText('middle dictionary definition');
});

test('queued MDX updates keep a failed dictionary and its error when the next update succeeds', async ({page, context, extensionId}) => {
    test.setTimeout(120_000);
    const base = 'https://updates.example.test/';
    const titles = ['Alpha', 'Bravo'];
    const files = await Promise.all(titles.map(async (title) => {
        const zip = new JSZip();
        zip.file('index.json', JSON.stringify({
            title,
            revision: '1',
            format: 3,
            isUpdatable: true,
            indexUrl: base + title + '.json',
            downloadUrl: base + title + '.mdx',
        }));
        zip.file('styles.css', '[data-sc-class~="sense"] { color: rgb(211, 33, 44); }');
        const readings = [
            ['犬', 'いぬ', '', '', 0, ['original Bravo'], 1, ''],
            ['犬', 'けん', '', '', 0, ['other reading'], 2, ''],
        ];
        zip.file('term_bank_1.json', JSON.stringify(title === 'Alpha' ? [['猫', '', '', '', 0, ['original Alpha'], 1, '']] : readings));
        return {name: title + '.zip', mimeType: 'application/zip', buffer: await zip.generateAsync({type: 'nodebuffer'})};
    }));
    const mdx = makeMdictFixture([{key: '犬', value: '<span class="sense">updated dog</span><img src="pet.png">'}], {title: 'Bravo'});
    const png = makeFixturePng([20, 40, 60, 255]);
    const mdd = makeMdictFixture([
        {key: 'pet.png', value: png},
        {key: 'theme.css', value: '.sense { color: rgb(12, 34, 56); }'},
    ], {mdd: true});
    let revision = '2';
    const first = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
    await page.route(base + '**', async (route) => {
        const path = route.request().url().slice(base.length);
        switch (path) {
            case 'Bravo.json':
            case 'moved/Bravo.json':
                await route.fulfill(path === 'Bravo.json' && revision === '3' ?
                    {status: 410} :
                    {json: {title: 'Bravo', revision, format: 3, indexUrl: base + 'moved/Bravo.json'}});
                break;
            case 'Alpha.json':
                await route.fulfill({json: {title: 'Alpha', revision, format: 3}});
                break;
            case '':
                await route.fulfill({contentType: 'text/html', body: '<a href="Alpha.mdx">A</a><a href="Bravo.mdx">B</a><a href="Bravo.mdd">media</a>'});
                break;
            case 'Alpha.mdx':
                await first.promise;
                await route.fulfill({body: Buffer.from(mdx.bytes.slice(0, 8))});
                break;
            case 'Bravo.mdd':
            case 'Bravo.mdx':
                await route.fulfill({body: Buffer.from(path === 'Bravo.mdd' ? mdd.bytes : mdx.bytes)});
                break;
            default:
                await route.fulfill({status: 404});
                break;
        }
    });
    await page.goto(`chrome-extension://${extensionId}/settings.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
    await page.locator('#dictionary-import-file-input').setInputFiles(files);
    await expect(page.locator('#dictionaries')).toContainText('2 installed, 2 enabled', {timeout: 30_000});
    // Revisit the second result before the update removes one reading.
    const search = await context.newPage();
    await search.goto(`chrome-extension://${extensionId}/search.html?query=犬`);
    const entries = search.locator('#dictionary-entries > [data-index]');
    await expect(entries).toHaveCount(2);
    await entries.nth(1).dispatchEvent('click');
    await entries.nth(1).locator('.headword-kanji-link').first()
        .click();
    await expect(search).toHaveURL(/type=kanji/);
    await search.goBack();
    await expect(entries.nth(1)).toHaveClass(/entry-current/);
    await page.locator('#dictionary-check-updates').click();
    await expect(page.locator('#dictionary-check-updates')).toHaveText('2 updates');
    try {
        for (const title of titles) {
            await page.locator(`.dictionary-update-available[data-download-url="${base}${title}.mdx"]`).click();
            await expect(page.locator('#dictionary-confirm-update-name')).toHaveText(title);
            await page.locator('#dictionary-confirm-update-button').click();
        }
    } finally {
        first.resolve();
    }
    await expect(async () => {
        const rows = /** @type {import('dictionary-importer').Summary[]} */ (await api(page, 'getDictionaryInfo'));
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(expect.arrayContaining([
            expect.objectContaining({title: 'Alpha', revision: '1'}),
            expect.objectContaining({title: 'Bravo', revision: '2', isUpdatable: true, indexUrl: base + 'moved/Bravo.json', downloadUrl: base + 'Bravo.mdx'}),
        ]));
    }).toPass({timeout: 30_000});
    await expect(page.locator('#dictionary-import-button')).toBeEnabled();
    const errors = page.locator('#dictionary-error p');
    await expect(errors).toHaveCount(1);
    await expect(errors).toContainText('Alpha.mdx');
    const media = /** @type {Array<{content: string}>} */ (await api(page, 'getMedia', {targets: [{dictionary: 'Bravo', path: 'mdict-media/pet.png'}]}));
    expect(Buffer.from(media[0].content, 'base64')).toEqual(Buffer.from(png));
    for (const [text, expected] of [['猫', 'original Alpha'], ['犬', 'updated dog']]) {
        const result = await api(page, 'termsFind', {
            text, details: {matchType: 'exact', deinflect: false, primaryReading: ''}, optionsContext: {depth: 0, url: page.url()},
        });
        expect(JSON.stringify(result)).toContain(expected);
    }
    await expect(entries).toHaveCount(1);
    const sense = search.locator('.entry-current [data-sc-class~="sense"]');
    await expect(sense).toHaveText('updated dog');
    await expect(sense).toHaveCSS('color', 'rgb(12, 34, 56)');
    // Only the new index knows about revision 3 after the provider moves.
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    revision = '3';
    await page.locator('#dictionary-check-updates').click();
    await expect(page.locator('#dictionary-check-updates')).toHaveText('2 updates');
    await expect(page.locator('.dictionary-update-available:visible')).toHaveCount(2);
});
