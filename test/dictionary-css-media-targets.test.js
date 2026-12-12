/* Copyright (C) 2026 Manabitan Authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
import {expect, vi} from 'vitest';
import {collectDictionaryCssMediaTargets} from '../ext/js/display/dictionary-css-media-targets.js';
import {createDomTest} from './fixtures/dom-test.js';

const domTest = createDomTest();

domTest('discovery combines inline and active pseudo-element resources without mutating CSS', ({window}) => {
    const container = window.document.createElement('div');
    container.dataset.dictionary = 'A';
    const element = window.document.createElement('span');
    element.dataset.scTag = 'span';
    element.style.backgroundImage = 'url("mdict-media/a.png")';
    container.appendChild(element);
    const before = element.style.cssText;
    const getStyle = vi.fn((_element, pseudo) => ({
        /**
         * @param {string} property
         * @returns {string}
         */
        getPropertyValue(property) {
            if (pseudo === '::before' && property === 'content') { return 'url("mdict-media/b.png") "blob:decoy"'; }
            if (pseudo === '::after' && property === 'background-image') { return 'url("blob:shared"), url(mdict-media/b.png)'; }
            return property === 'mask-image' ? 'url(blob:mask)' : 'none';
        },
    }));
    vi.stubGlobal('getComputedStyle', getStyle);
    try {
        const result = collectDictionaryCssMediaTargets(container, [{
            name: 'A',
            enabled: true,
            styles: '.active{content:url(mdict-media/b.png)} .unused{background:url(mdict-media/unused.png)}',
        }], 'chrome-extension://example/search.html');
        expect(result.targets).toStrictEqual([
            {dictionary: 'A', path: 'mdict-media/a.png'},
            {dictionary: 'A', path: 'mdict-media/b.png'},
        ]);
        expect(result.activeBlobUrls).toStrictEqual(new Set(['blob:shared', 'blob:mask']));
        expect(result.inlineStyleElements).toStrictEqual([{element, dictionary: 'A'}]);
        expect(element.style.cssText).toBe(before);
        expect(getStyle.mock.calls.map(([, pseudo]) => pseudo)).toStrictEqual([null, '::before', '::after']);
    } finally {
        vi.unstubAllGlobals();
    }
});

domTest('list markers, first lines, first letters and mask borders resolve active dictionary images', ({window}) => {
    const container = window.document.createElement('div');
    container.dataset.dictionary = 'A';
    const element = window.document.createElement('span');
    element.dataset.scTag = 'li';
    container.appendChild(element);
    const styles = [
        'li::MARKER { content: url(mdict-media/marker.png) }',
        'li:first-letter { background: url(mdict-media/letter.png) }',
        'li::first-line { background: url(mdict-media/line.png) }',
        'li { -webkit-mask-box-image: url(mdict-media/mask.png) }',
        '.inactive::marker { content: url(mdict-media/unused.png) }',
    ].join('\n');
    vi.stubGlobal('getComputedStyle', (/** @type {Element} */ _element, /** @type {string|null} */ pseudo) => ({
        /**
         * @param {string} property
         * @returns {string}
         */
        getPropertyValue(property) {
            if (pseudo === '::marker' && property === 'content') { return 'url(mdict-media/marker.png)'; }
            if (pseudo === '::first-letter' && property === 'background-image') { return 'url(mdict-media/letter.png)'; }
            if (pseudo === '::first-line' && property === 'background-image') { return 'url(mdict-media/line.png)'; }
            if (pseudo === null && property === '-webkit-mask-box-image-source') { return 'url(mdict-media/mask.png)'; }
            return 'none';
        },
    }));
    try {
        const {targets} = collectDictionaryCssMediaTargets(container, [{name: 'A', enabled: true, styles}], 'chrome-extension://example/search.html');
        expect(targets).toStrictEqual(['mask', 'marker', 'letter', 'line'].map((name) => ({dictionary: 'A', path: `mdict-media/${name}.png`})));
    } finally {
        vi.unstubAllGlobals();
    }
});

domTest('discovery skips computed-style reads without enabled dictionary media CSS', ({window}) => {
    const container = window.document.createElement('div');
    container.dataset.dictionary = 'A';
    const element = window.document.createElement('span');
    element.dataset.scTag = 'span';
    container.appendChild(element);
    const getStyle = vi.fn();
    vi.stubGlobal('getComputedStyle', getStyle);
    try {
        for (const styles of ['', '.sense{color:red}']) {
            const result = collectDictionaryCssMediaTargets(container, [{name: 'A', enabled: true, styles}], 'chrome-extension://example/search.html');
            expect(result).toStrictEqual({targets: [], activeBlobUrls: new Set(), inlineStyleElements: []});
        }
        expect(getStyle).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllGlobals();
    }
});
