/* SPDX-License-Identifier: GPL-3.0-or-later */
import {JSDOM} from 'jsdom';
import {afterEach, expect, test, vi} from 'vitest';
import {ReaderMedia, renderDictionaryResults} from '../ext/web/render.js';

afterEach(() => { vi.unstubAllGlobals(); });

test('dictionary links respect the same Unicode limit as worker lookups', () => {
    const dom = new JSDOM('<a></a>');
    vi.stubGlobal('AbortController', dom.window.AbortController);
    const lookup = vi.fn();
    const manager = new ReaderMedia(/** @type {import('../ext/web/client.js').ManabiTanWebClient} */ ({}), lookup);
    try {
        const link = dom.window.document.querySelector('a');
        if (!link) { throw new Error('Missing link'); }
        const target = '日' + '𠮷'.repeat(255);
        manager.prepareLink(link, 'https://reader.example.test/?query=' + encodeURIComponent(target), true);
        link.click();
        const tooLong = dom.window.document.createElement('a');
        manager.prepareLink(tooLong, 'https://reader.example.test/?query=' + encodeURIComponent(target + '語'), true);
        tooLong.click();
        expect(tooLong.hasAttribute('href')).toBe(false);
        expect(lookup).toHaveBeenCalledExactlyOnceWith(target);
    } finally {
        manager.dispose();
        dom.window.close();
    }
});

/**
 * @param {object[]} entries
 * @param {import('translator').DictionaryAvailability[]} [dictionaryAvailability]
 * @returns {{dom: JSDOM, container: HTMLElement, dispose: () => void}}
 */
function render(entries, dictionaryAvailability = []) {
    const dom = new JSDOM('<div id="results"></div>', {url: 'https://reader.example.test/'});
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    const container = dom.window.document.getElementById('results');
    if (!container) { throw new Error('Missing render container'); }
    const result = /** @type {import('../ext/web/client.js').LookupResult} */ (/** @type {unknown} */ ({dictionaryEntries: entries, dictionaryAvailability}));
    const client = /** @type {import('../ext/web/client.js').ManabiTanWebClient} */ (/** @type {unknown} */ (Object.assign(new EventTarget(), {media: async () => null})));
    const dispose = renderDictionaryResults(container, result, client, () => {});
    return {dom, container, dispose};
}

test.each([false, true])('incomplete lookup warns without losing healthy results (has entry: %s)', (hasEntry) => {
    const healthy = {headwords: [{term: '猫', reading: 'ねこ'}], definitions: [], frequencies: []};
    const {dom, container, dispose} = render(hasEntry ? [healthy] : [], [
        {dictionary: 'Unavailable', generationId: '123', status: 'repairing', reason: 'internal details'},
        {dictionary: 'Damaged', generationId: '456', status: 'reimportRequired', reason: null},
    ]);
    try {
        expect(container.textContent).not.toContain('No matching dictionary entries');
        expect(container.textContent).not.toContain('internal details');
        expect(container.textContent).toContain('Unavailable');
        expect(container.textContent).toContain('Damaged');
        expect(container.textContent).toContain('Reimport');
        expect(container.querySelectorAll('.headword')).toHaveLength(hasEntry ? 1 : 0);
    } finally {
        dispose();
        dom.window.close();
    }
});

test('Reader retains image descriptions, pixel sizes and explicit em units', async () => {
    const entries = [
        {type: 'image', path: 'a.png', width: 64, height: 32, preferredWidth: 24, description: '<bridge> & river', alt: 'Bridge <alt>'},
        {
            type: 'structured-content',
            content: [
                {tag: 'img', path: 'b.png', width: 16, height: 12, description: 'second'},
                {tag: 'img', path: 'c.png', preferredWidth: 2, sizeUnits: 'em'},
            ],
        },
    ];
    const {dom, container, dispose} = render([{headwords: [], definitions: [{dictionary: 'Images', entries}], frequencies: []}]);
    try {
        expect([...container.querySelectorAll('.gloss-image-description')].map((node) => node.textContent)).toEqual(['<bridge> & river', 'second']);
        expect(container.querySelector('bridge')).toBeNull();
        const images = container.querySelectorAll('.gloss-image-container');
        expect([...images].map((node) => node.getAttribute('style'))).toEqual(['width: 24px;', 'width: 16px;', 'width: 2em;']);
        await vi.waitFor(() => expect(container.querySelectorAll('[data-image-load-state="load-error"]')).toHaveLength(3));
        expect(container.querySelector('.gloss-image-link')?.textContent).toBe('Bridge <alt>');
        expect(container.querySelector('alt')).toBeNull();
        expect(container.textContent).toContain('Image failed to load');
    } finally {
        dispose();
        dom.window.close();
    }
});

test('a complete lookup with no entries still reports a miss', () => {
    const {dom, container, dispose} = render([]);
    try {
        expect(container.textContent).toBe('No matching dictionary entries.');
    } finally {
        dispose();
        dom.window.close();
    }
});

test('web renderer bounds headword count and strings and reports omitted senses', () => {
    const headwords = Array.from({length: 33}, () => ({term: '猫'.repeat(300), reading: 'ねこ'.repeat(300)}));
    const definitions = Array.from({length: 31}, () => ({dictionary: 'Fixture', entries: []}));
    const {dom, container, dispose} = render([{headwords, definitions, frequencies: []}]);
    try {
        expect(container.querySelectorAll('ruby')).toHaveLength(32);
        expect(container.querySelector('ruby')?.textContent?.length).toBeLessThanOrEqual(512);
        expect(container.querySelectorAll('.dictionary-name')).toHaveLength(30);
        expect(container.textContent).toContain('Some dictionary content was omitted');
    } finally {
        dispose();
        dom.window.close();
    }
});

test('web renderer reports truncated definition entry lists', () => {
    const entry = {
        headwords: [{term: '猫', reading: 'ねこ'}],
        frequencies: [],
        definitions: [{
            dictionary: 'Fixture',
            entries: Array.from({length: 101}, () => 'short definition'),
        }],
    };
    const {dom, container, dispose} = render([entry]);
    try {
        expect(container.querySelectorAll('ol li')).toHaveLength(100);
        expect(container.textContent).toContain('Some dictionary content was omitted');
    } finally {
        dispose();
        dom.window.close();
    }
});
