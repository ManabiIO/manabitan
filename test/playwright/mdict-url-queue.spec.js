/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {expect, test} from './playwright-util.js';

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} extensionId
 */
async function openImport(page, extensionId) {
    await page.goto(`chrome-extension://${extensionId}/settings.html`);
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await page.locator('input#advanced-checkbox').evaluate((/** @type {HTMLInputElement} */ input) => {
        if (!input.checked) { input.click(); }
    });
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
}

test('MDX URL downloads preserve edits and prevent duplicate or premature submission', async ({page, extensionId}) => {
    const url = 'https://example.test/Book.mdx';
    const edited = 'https://example.test/Another.mdx';
    const input = page.locator('#dictionary-import-url-text');
    const add = page.locator('#dictionary-import-url-button');
    const pending = page.locator('.dictionary-import-source');
    await openImport(page, extensionId);
    let requests = 0;
    await page.route('https://example.test/', async (route) => { await route.fulfill({status: 404}); });
    await page.route(url, async (route) => {
        ++requests;
        await route.fulfill({body: 'definitions'});
    });
    await input.fill(url);
    // Dispatch in the same turn so even a fast response cannot hide a double submit.
    const locked = await add.evaluate((/** @type {HTMLButtonElement} */ button, value) => {
        button.click();
        button.click();
        const textarea = /** @type {HTMLTextAreaElement} */ (document.querySelector('#dictionary-import-url-text'));
        textarea.value = value;
        textarea.dispatchEvent(new Event('input', {bubbles: true}));
        return button.disabled;
    }, edited);
    await expect(pending.first()).toBeVisible();
    await expect(add).toBeEnabled();
    expect(locked).toBe(true);
    expect(requests).toBe(1);
    await expect(input).toHaveValue(edited);
    await input.fill(url);
    await add.click();
    await expect(input).toHaveValue('');
    await expect(pending).toHaveCount(1);
    expect(requests).toBe(1);
});

test('MDX URL retry keeps only failures and lets users discard one incomplete set', async ({page, extensionId}) => {
    const good = 'https://example.test/one/Book.mdx';
    const retry = 'https://example.test/two/Book.mdx';
    const input = page.locator('#dictionary-import-url-text');
    const add = page.locator('#dictionary-import-url-button');
    const confirm = page.locator('#dictionary-import-confirm-button');
    const pending = page.locator('.dictionary-import-source');
    await openImport(page, extensionId);
    let attempts = 0;
    await page.route('https://example.test/**', async (route) => {
        const url = route.request().url();
        if (url === retry && ++attempts === 1) {
            await route.fulfill({status: 503});
        } else if (url.endsWith('/')) {
            await route.fulfill({contentType: 'text/html', body: url.endsWith('/two/') ? '<a href="Book.mdx">MDX</a><a href="Book.mdd">MDD</a>' : ''});
        } else {
            await route.fulfill({body: 'fixture'});
        }
    });
    await input.fill([good, retry].join('\n'));
    await add.click();
    await expect(pending).toHaveCount(1);
    await expect(input).toHaveValue(retry);
    await expect(page.locator('#dictionary-import-modal [role="alert"]')).toContainText('503');
    expect(await add.evaluate((/** @type {HTMLButtonElement} */ button) => {
        button.click();
        return /** @type {HTMLButtonElement} */ (document.querySelector('#dictionary-import-confirm-button')).disabled;
    })).toBe(true);
    await expect(pending).toHaveCount(2);
    await expect(page.locator('#dictionary-import-modal [role="alert"]')).toBeHidden();
    await expect(pending.last()).toContainText('1 matching MDD file');
    await page.setViewportSize({width: 320, height: 844});
    expect(await page.locator('.dictionary-import-scroll-body').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await pending.first().getByRole('button', {name: /Remove/u}).click();
    await expect(pending).toHaveCount(1);
    await expect(pending).toContainText('1 matching MDD file');
    await expect(confirm).toBeEnabled();
    await pending.getByRole('button', {name: /Remove/u}).click();
    await expect(confirm).toBeDisabled();
    await expect(page.locator('#dictionary-import-source-empty')).toBeVisible();
    await expect(input).toBeFocused();
    await input.fill(retry);
    await add.click();
    await expect(pending).toHaveCount(1);
    expect(attempts).toBe(3);
});

test('MDX URL queue ignores fragments within and across batches while keeping distinct query strings', async ({page, extensionId}) => {
    await openImport(page, extensionId);
    const input = page.locator('#dictionary-import-url-text');
    const add = page.locator('#dictionary-import-url-button');
    const pending = page.locator('.dictionary-import-source');
    const url = 'https://example.test/Book.mdx';
    /** @type {string[]} */
    const downloads = [];
    await page.route('https://example.test/**', async (route) => {
        const request = new URL(route.request().url());
        if (request.pathname.endsWith('.mdx')) {
            downloads.push(request.search);
            await route.fulfill({body: 'definitions'});
        } else {
            await route.fulfill({status: 404});
        }
    });
    await input.fill(url + '?v=1#top\n' + url + '?v=1#bottom');
    await add.click();
    await expect(add).toBeEnabled();
    await expect(pending).toHaveCount(1);
    await input.fill(url + '?v=1\n' + url + '?v=2');
    await add.click();
    await expect(add).toBeEnabled();
    await expect(pending).toHaveCount(2);
    expect(downloads).toEqual(['?v=1', '?v=2']);
});
