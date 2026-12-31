/* Copyright (C) 2026 Manabitan Authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
import {expect, test, vi} from 'vitest';
import {Display} from '../ext/js/display/display.js';
import {createDomTest} from './fixtures/dom-test.js';

const domTest = createDomTest();

for (const attribute of ['data-sc-id', 'data-sc-tag']) {
    domTest(`display resolves CSS images on elements selected only by ${attribute}`, async ({window}) => {
        const display = /** @type {Display} */ (Object.create(Display.prototype));
        const token = /** @type {import('core').TokenObject} */ ({});
        const container = window.document.createElement('div');
        const dictionaryContainer = window.document.createElement('div');
        dictionaryContainer.dataset.dictionary = 'A';
        const element = window.document.createElement('span');
        element.setAttribute(attribute, 'hero');
        dictionaryContainer.appendChild(element);
        container.appendChild(dictionaryContainer);
        const resolve = vi.fn().mockResolvedValue(false);
        Reflect.set(display, '_options', {dictionaries: [{name: 'A', enabled: true, styles: `[${attribute}="hero"]{background:url("mdict-media/icon.png")}`}]});
        Reflect.set(display, '_setContentToken', token);
        Reflect.set(display, '_container', container);
        Reflect.set(display, '_dictionaryCssMediaResolver', {
            retainActive: vi.fn(),
            resolve,
            /**
             * @param {string} _dictionary
             * @param {string} css
             * @returns {string}
             */
            rewriteStyles(_dictionary, css) { return css; },
        });
        vi.stubGlobal('getComputedStyle', () => ({
            /**
             * @param {string} property
             * @returns {string}
             */
            getPropertyValue(property) {
                return property === 'background-image' ? 'url("mdict-media/icon.png")' : 'none';
            },
        }));
        try {
            await Display.prototype._resolveDictionaryCssMedia.call(display, token);
            expect(resolve).toHaveBeenCalledExactlyOnceWith([{dictionary: 'A', path: 'mdict-media/icon.png'}]);
        } finally {
            vi.unstubAllGlobals();
        }
    });
}

test.each([
    'images/slash%2Fname.png',
    'images/backslash%5Cname.png',
    'images/literal%20name.png',
    'images/double%252Fname.png',
    'images/bad%ZZname.png',
    'images/hash#name.png',
    'images/query?name.png',
])('display resolves the declared CSS filename identity: %s', async (name) => {
    const display = /** @type {Display} */ (Object.create(Display.prototype));
    const token = /** @type {import('core').TokenObject} */ ({});
    const path = `mdict-media/${name}`;
    const baseUrl = 'chrome-extension://example/search.html';
    const resolve = vi.fn().mockResolvedValue(false);
    const element = {style: {cssText: ''}, closest: () => ({dataset: {dictionary: 'A'}})};
    Reflect.set(display, '_options', {dictionaries: [{name: 'A', enabled: true, styles: `.image{background:url("${path}")}`}]});
    Reflect.set(display, '_setContentToken', token);
    Reflect.set(display, '_container', {querySelectorAll: () => [element]});
    Reflect.set(display, '_dictionaryCssMediaResolver', {
        retainActive: vi.fn(),
        resolve,
        /**
         * @param {string} _dictionary
         * @param {string} css
         * @returns {string}
         */
        rewriteStyles(_dictionary, css) { return css; },
    });
    vi.stubGlobal('window', {location: {href: baseUrl}});
    vi.stubGlobal('getComputedStyle', () => ({
        /**
         * @param {string} property
         * @returns {string}
         */
        getPropertyValue(property) {
            return property === 'background-image' ? `url("${new URL(path, baseUrl).href}")` : 'none';
        },
    }));
    try {
        await Display.prototype._resolveDictionaryCssMedia.call(display, token);
        expect(resolve).toHaveBeenCalledExactlyOnceWith([{dictionary: 'A', path}]);
    } finally {
        vi.unstubAllGlobals();
    }
});

test('display preserves distinct dictionary/path pairs before resolver batching', async () => {
    const display = /** @type {Display} */ (Object.create(Display.prototype));
    const token = /** @type {import('core').TokenObject} */ ({});
    const first = {dictionary: 'A', path: 'mdict-media/x\u001fmdict-media/a.png'};
    const second = {dictionary: 'A\u001fmdict-media/x', path: 'mdict-media/a.png'};
    const resolve = vi.fn().mockResolvedValue(false);
    const elements = [
        {
            style: {cssText: String.raw`background: url("mdict-media/x\1f mdict-media/a.png")`},
            closest: () => ({dataset: {dictionary: first.dictionary}}),
        },
        {
            style: {cssText: 'background: url("mdict-media/a.png")'},
            closest: () => ({dataset: {dictionary: second.dictionary}}),
        },
    ];
    const querySelectorAll = vi.fn().mockReturnValue(elements);
    Reflect.set(display, '_options', {dictionaries: []});
    Reflect.set(display, '_setContentToken', token);
    Reflect.set(display, '_container', {querySelectorAll});
    Reflect.set(display, '_dictionaryCssMediaResolver', {
        retainActive: vi.fn(),
        resolve,
        /**
         * @param {string} _dictionary
         * @param {string} css
         * @returns {string}
         */
        rewriteStyles(_dictionary, css) { return css; },
    });
    vi.stubGlobal('window', {location: {href: 'chrome-extension://example/search.html'}});
    try {
        await Display.prototype._resolveDictionaryCssMedia.call(display, token);
        expect(querySelectorAll).toHaveBeenCalledExactlyOnceWith('[data-sc-tag], [data-sc-id], [data-sc-class], [style*="mdict-media/"], [style*="blob:"]');
        expect(resolve).toHaveBeenCalledExactlyOnceWith([first, second]);
    } finally {
        vi.unstubAllGlobals();
    }
});
