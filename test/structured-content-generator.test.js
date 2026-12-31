/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2020-2022  Yomichan Authors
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

import {afterAll, describe, expect, test, vi} from 'vitest';
import {DisplayContentManager} from '../ext/js/display/display-content-manager.js';
import {StructuredContentGenerator} from '../ext/js/display/structured-content-generator.js';
import {AnkiTemplateRendererContentManager} from '../ext/js/templates/anki-template-renderer-content-manager.js';
import {setupDomTest} from './fixtures/dom-test.js';

const testEnv = await setupDomTest();
afterAll(async () => {
    await testEnv.teardown(global);
});

describe('StructuredContentGenerator image geometry', () => {
    test.each([
        {data: {}, width: 100, height: 100},
        {data: {width: 0, height: 0}, width: 100, height: 100},
        {data: {width: 64, height: 0}, width: 100, height: 100},
        {data: {width: 0, height: 32}, width: 100, height: 100},
        {data: {width: Number.NaN, height: 32}, width: 100, height: 100},
        {data: {width: 64, height: Number.POSITIVE_INFINITY}, width: 100, height: 100},
        {data: {width: 64, height: 32}, width: 64, height: 32},
        {data: {width: 64, height: 32, preferredWidth: 20}, width: 20, height: 10},
        {data: {width: 64, height: 32, preferredHeight: 20}, width: 40, height: 20},
        {data: {width: 0, height: 0, preferredWidth: 20}, width: 20, height: 20},
        {data: {width: 0, height: 0, preferredHeight: 20}, width: 20, height: 20},
        {data: {width: 0, height: 0, preferredWidth: 20, preferredHeight: 10}, width: 20, height: 10},
        {data: {width: 64, height: 32, preferredWidth: 0, preferredHeight: 0}, width: 64, height: 32},
        {data: {width: 64, height: 32, preferredWidth: -1, preferredHeight: Number.NaN}, width: 64, height: 32},
        {data: {width: 64, height: 32, preferredWidth: Number.POSITIVE_INFINITY}, width: 64, height: 32},
        {data: {width: 64, height: 32, preferredWidth: 0.25}, width: 0.25, height: 0.125},
    ])('produces usable geometry for $data', ({data, width, height}) => {
        const {window} = testEnv;
        const mediaProvider = /** @type {import('../ext/js/templates/template-renderer-media-provider.js').TemplateRendererMediaProvider} */ (/** @type {unknown} */ ({getMedia: () => 'image.png'}));
        const manager = new AnkiTemplateRendererContentManager(mediaProvider, /** @type {import('anki-templates').NoteData} */ (/** @type {unknown} */ ({})));
        const generator = new StructuredContentGenerator(manager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
        const node = generator.createDefinitionImage({tag: 'img', path: 'image.png', ...data}, 'Images');
        expect(node.querySelector('.gloss-image-container')?.getAttribute('style')).toBe(`width: ${width}em;`);
        expect(node.querySelector('.gloss-image-sizer')?.getAttribute('style')).toBe(`padding-top: ${height / width * 100}%;`);
        const image = /** @type {HTMLImageElement} */ (node.querySelector('img'));
        expect(image.width).toBe(Math.max(1, Math.ceil(width)));
        expect(image.height).toBe(Math.max(1, Math.ceil(height)));
        expect(image.getAttribute('src')).toBe('image.png');
    });

    test('preserves em sizing and gives tiny popup images a nonzero drawing surface', () => {
        const {window} = testEnv;
        const manager = new DisplayContentManager(/** @type {import('../ext/js/display/display.js').Display} */ (/** @type {unknown} */ ({})));
        const generator = new StructuredContentGenerator(manager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
        const prototype = window.HTMLCanvasElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, 'transferControlToOffscreen');
        /**
         * @this {HTMLCanvasElement}
         * @returns {{width: number, height: number}}
         */
        function transferControlToOffscreen() {
            return {width: this.width, height: this.height};
        }
        Object.defineProperty(prototype, 'transferControlToOffscreen', {
            configurable: true,
            value: transferControlToOffscreen,
        });
        try {
            for (const preferredWidth of [2, 0.001]) {
                const node = generator.createDefinitionImage({tag: 'img', path: 'image.png', width: 64, height: 32, preferredWidth, sizeUnits: 'em'}, 'Images');
                expect(node.dataset.sizeUnits).toBe('em');
                const canvas = /** @type {HTMLCanvasElement} */ (node.querySelector('canvas'));
                const pixels = preferredWidth * 14 * 2 * window.devicePixelRatio;
                expect(canvas.width).toBe(Math.max(1, Math.ceil(pixels)));
                expect(canvas.height).toBe(Math.max(1, Math.ceil(pixels / 2)));
                expect(manager.loadMediaRequests.at(-1)?.canvas).toMatchObject({width: canvas.width, height: canvas.height});
            }
        } finally {
            if (typeof descriptor === 'undefined') {
                Reflect.deleteProperty(prototype, 'transferControlToOffscreen');
            } else {
                Object.defineProperty(prototype, 'transferControlToOffscreen', descriptor);
            }
        }
    });
});

describe('StructuredContentGenerator MDX rendering compatibility', () => {
    const {window} = testEnv;

    test('preserves migrated MDX selector data on links and images', () => {
        const mediaProvider = /** @type {import('../ext/js/templates/template-renderer-media-provider.js').TemplateRendererMediaProvider} */ (/** @type {unknown} */ ({
            getMedia: vi.fn().mockReturnValue('https://example.invalid/cover.jpg'),
        }));
        const contentManager = new AnkiTemplateRendererContentManager(
            mediaProvider,
            /** @type {import('anki-templates').NoteData} */ (/** @type {unknown} */ ({})),
        );
        const generator = new StructuredContentGenerator(contentManager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));

        const node = generator.createStructuredContent({
            tag: 'div',
            data: {tag: 'div', class: 'entry main', id: 'entry'},
            content: [
                {
                    tag: 'a',
                    href: '?query=target',
                    data: {tag: 'a', class: 'jump'},
                    style: {color: 'red', fontWeight: 'bold'},
                    content: ['jump'],
                },
                {
                    tag: 'img',
                    path: 'mdict-media/images/cover.jpg',
                    data: {tag: 'img', class: 'icon', id: 'cover'},
                    width: 64,
                    height: 32,
                    alt: 'Cover',
                },
            ],
        }, 'Test Dictionary');

        window.document.body.appendChild(node);

        const entry = node.querySelector('[data-sc-tag="div"][data-sc-class~="entry"][data-sc-id="entry"]');
        const link = /** @type {HTMLAnchorElement|null} */ (node.querySelector('[data-sc-tag="a"][data-sc-class~="jump"]'));
        const image = /** @type {HTMLAnchorElement|null} */ (node.querySelector('[data-sc-tag="img"][data-sc-class~="icon"][data-sc-id="cover"]'));

        expect(entry).not.toBeNull();
        expect(link).not.toBeNull();
        expect(link?.getAttribute('href')).toBe('#');
        expect(link?.style.color).toBe('red');
        expect(link?.style.fontWeight).toBe('bold');
        expect(image).not.toBeNull();
        expect(image?.getAttribute('data-path')).toBe('mdict-media/images/cover.jpg');
        expect(image?.querySelector('img.gloss-image')?.getAttribute('src')).toBe('https://example.invalid/cover.jpg');
    });

    test('only the enclosing link handles image clicks, even through formatting', () => {
        const display = {setContent: vi.fn()};
        const manager = new DisplayContentManager(/** @type {import('../ext/js/display/display.js').Display} */ (/** @type {unknown} */ (display)));
        const open = vi.spyOn(manager, 'openMediaInTab').mockResolvedValue();
        const generator = new StructuredContentGenerator(manager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
        const prototype = window.HTMLCanvasElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, 'transferControlToOffscreen');
        Object.defineProperty(prototype, 'transferControlToOffscreen', {configurable: true, value: () => ({})});
        try {
            /** @type {import('structured-content').ImageElement} */
            const icon = {tag: 'img', path: 'icon.png', alt: 'Listen'};
            const node = generator.createStructuredContent([
                {tag: 'a', href: 'media:voice%201.mp3', content: {tag: 'span', content: [icon]}},
                {tag: 'a', href: '#', content: {tag: 'a', href: 'media:disabled.mp3', content: icon}},
                {tag: 'a', href: '?query=target&wildcards=off', content: {tag: 'table', content: {tag: 'tr', content: {tag: 'td', content: icon}}}},
                icon,
            ], 'Test');
            const images = node.querySelectorAll('canvas');
            expect(images).toHaveLength(4);
            expect(node.querySelectorAll('.gloss-image-link[tabindex]')).toHaveLength(1);
            const standalone = /** @type {HTMLElement} */ (images[3].closest('.gloss-image-link'));
            expect(standalone.tabIndex).toBe(0);
            expect(standalone.getAttribute('role')).toBe('link');
            standalone.dispatchEvent(new window.KeyboardEvent('keydown', {key: 'Enter', repeat: true}));
            expect(open).not.toHaveBeenCalled();
            expect(manager.loadMediaRequests.map(({path}) => path)).toEqual(new Array(4).fill('icon.png'));
            expect(images[0].getAttribute('aria-label')).toBe('Listen');
            images[0].click();
            expect(open.mock.calls.map(([path]) => path)).toEqual(['voice 1.mp3']);
            images[1].click();
            images[2].click();
            expect(display.setContent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({params: {query: 'target', wildcards: 'off'}}));
            images[3].click();
            expect(open.mock.calls.map(([path]) => path)).toEqual(['voice 1.mp3', 'icon.png']);
            expect(node.querySelector('a a')).toBeNull();
            manager.unloadAll();
            images[0].click();
            standalone.dispatchEvent(new window.KeyboardEvent('keydown', {key: 'Enter'}));
            images[3].click();
            expect(open).toHaveBeenCalledTimes(2);
        } finally {
            manager.unloadAll();
            if (typeof descriptor === 'undefined') {
                Reflect.deleteProperty(prototype, 'transferControlToOffscreen');
            } else {
                Object.defineProperty(prototype, 'transferControlToOffscreen', descriptor);
            }
        }
    });

    test('Anki HTML keeps linked images inside the authored destination after serialization', () => {
        const provider = /** @type {import('../ext/js/templates/template-renderer-media-provider.js').TemplateRendererMediaProvider} */ (/** @type {unknown} */ ({getMedia: () => 'icon.png'}));
        const manager = new AnkiTemplateRendererContentManager(provider, /** @type {import('anki-templates').NoteData} */ (/** @type {unknown} */ ({})));
        const generator = new StructuredContentGenerator(manager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
        const node = generator.createStructuredContent({
            tag: 'a', href: 'https://example.org/entry', content: {tag: 'img', path: 'icon.png', alt: 'Entry'},
        }, 'Test');
        const card = new window.DOMParser().parseFromString(node.outerHTML, 'text/html');
        expect(card.querySelectorAll('a')).toHaveLength(1);
        expect(card.querySelector('a[href="https://example.org/entry"] img[alt="Entry"]')?.getAttribute('src')).toBe('icon.png');
        expect(node.querySelector('.gloss-image-link')?.hasAttribute('href')).toBe(false);
        manager.unloadAll();
        expect(node.querySelector('img')?.hasAttribute('src')).toBe(false);
    });

    test('media links open dictionary media in display mode', async () => {
        const display = {
            application: {
                api: {
                    getMedia: vi.fn(),
                },
            },
            setContent: vi.fn(),
        };
        const contentManager = new DisplayContentManager(/** @type {import('../ext/js/display/display.js').Display} */ (/** @type {unknown} */ (display)));
        const openMediaInTab = vi.fn().mockResolvedValue(void 0);
        Reflect.set(contentManager, 'openMediaInTab', openMediaInTab);

        const generator = new StructuredContentGenerator(contentManager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
        const node = generator.createStructuredContent({
            tag: 'a',
            href: 'media:mdict-media/audio/ping.mp3',
            data: {tag: 'a', class: 'sound'},
            content: ['play'],
        }, 'Test Dictionary');

        window.document.body.appendChild(node);
        const link = node.querySelector('[data-sc-class="sound"]');
        if (!(link instanceof window.HTMLAnchorElement)) {
            throw new Error('Expected media link anchor');
        }
        link.dispatchEvent(new window.MouseEvent('click', {bubbles: true, cancelable: true}));

        expect(link.getAttribute('href')).toBe('#');
        expect(link.dataset.scClass).toBe('sound');
        expect(openMediaInTab).toHaveBeenCalledWith('mdict-media/audio/ping.mp3', 'Test Dictionary', /** @type {Window} */ (/** @type {unknown} */ (window)));
    });

    test('malformed media links fall back to the raw path in display mode', async () => {
        const display = {
            application: {
                api: {
                    getMedia: vi.fn(),
                },
            },
            setContent: vi.fn(),
        };
        const contentManager = new DisplayContentManager(/** @type {import('../ext/js/display/display.js').Display} */ (/** @type {unknown} */ (display)));
        const openMediaInTab = vi.fn().mockResolvedValue(void 0);
        Reflect.set(contentManager, 'openMediaInTab', openMediaInTab);

        const generator = new StructuredContentGenerator(contentManager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
        const node = generator.createStructuredContent({
            tag: 'a',
            href: 'media:mdict-media/audio/%E0%A4%A.mp3',
            data: {tag: 'a', class: 'sound'},
            content: ['play'],
        }, 'Test Dictionary');

        window.document.body.appendChild(node);
        const link = node.querySelector('[data-sc-class="sound"]');
        if (!(link instanceof window.HTMLAnchorElement)) {
            throw new Error('Expected media link anchor');
        }
        link.dispatchEvent(new window.MouseEvent('click', {bubbles: true, cancelable: true}));

        expect(link.getAttribute('href')).toBe('#');
        expect(openMediaInTab).toHaveBeenCalledWith('mdict-media/audio/%E0%A4%A.mp3', 'Test Dictionary', /** @type {Window} */ (/** @type {unknown} */ (window)));
    });

    test('media click failures are reported without an unhandled rejection', async () => {
        const failure = new Error('Media retrieval failed');
        const display = {
            application: {api: {getMedia: vi.fn().mockRejectedValue(failure)}},
            onError: vi.fn(),
        };
        const contentManager = new DisplayContentManager(/** @type {import('../ext/js/display/display.js').Display} */ (/** @type {unknown} */ (display)));
        const generator = new StructuredContentGenerator(contentManager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
        const node = generator.createStructuredContent({tag: 'a', href: 'media:mdict-media/ping.wav', content: 'play'}, 'Audio');
        const link = node.querySelector('a');
        expect(link).not.toBeNull();
        link?.dispatchEvent(new window.MouseEvent('click', {bubbles: true, cancelable: true}));
        await vi.waitFor(() => { expect(display.onError).toHaveBeenCalledWith(failure); });
    });
});


describe('StructuredContentGenerator image text', () => {
    test('Reader shows plain alternative text if image bytes fail to decode', () => {
        const {window} = testEnv;
        const generator = new StructuredContentGenerator({
            loadMediaUrl: (_path, _dictionary, loaded) => { loaded('blob:broken'); },
            prepareLink() {},
            async openMediaInTab() {},
        }, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
        const node = generator.createStructuredContent({tag: 'img', path: 'bad.png', alt: '<image>', description: 'Caption'}, 'Images');
        const image = node.querySelector('img');
        expect(image?.getAttribute('src')).toBe('blob:broken');
        image?.dispatchEvent(new window.Event('error'));
        expect(node.querySelector('[data-image-load-state="load-error"]')?.textContent).toBe('<image>');
        expect(node.querySelector('.gloss-image-description')?.textContent).toBe('Caption');
        expect(node.querySelector('image')).toBeNull();
    });

    test.each(['display', 'anki'])('preserves authored image text in %s mode', (mode) => {
        const {window} = testEnv;
        const mediaProvider = /** @type {import('../ext/js/templates/template-renderer-media-provider.js').TemplateRendererMediaProvider} */ (/** @type {unknown} */ ({getMedia: () => 'image.png'}));
        const manager = mode === 'display' ?
            new DisplayContentManager(/** @type {import('../ext/js/display/display.js').Display} */ (/** @type {unknown} */ ({}))) :
            new AnkiTemplateRendererContentManager(mediaProvider, /** @type {import('anki-templates').NoteData} */ (/** @type {unknown} */ ({})));
        const prototype = window.HTMLCanvasElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, 'transferControlToOffscreen');
        Object.defineProperty(prototype, 'transferControlToOffscreen', {configurable: true, value: () => ({})});
        try {
            const generator = new StructuredContentGenerator(manager, window.document, /** @type {Window} */ (/** @type {unknown} */ (window)));
            const node = generator.createStructuredContent({tag: 'img', path: 'image.png', alt: 'A <red> bridge', description: 'The bridge & river\nSecond line', title: 'A bridge'}, 'Images');
            const image = node.querySelector('.gloss-image');
            expect(image).not.toBeNull();
            expect(image?.getAttribute(mode === 'display' ? 'aria-label' : 'alt')).toBe('A <red> bridge');
            expect(node.querySelector('a')?.getAttribute('aria-label')).toBe('A <red> bridge');
            const description = node.querySelector('.gloss-image-description');
            expect(description?.textContent).toBe('The bridge & river\nSecond line');
            expect(description?.previousElementSibling?.classList.contains('gloss-image-link')).toBe(true);
            expect(node.querySelectorAll('.gloss-image-description')).toHaveLength(1);
            expect(description?.parentElement?.classList.contains('gloss-sc-image')).toBe(true);
            expect(node.querySelector('red')).toBeNull();
            expect(node.querySelector('.gloss-image-container')?.getAttribute('title')).toBe('A bridge');
        } finally {
            if (typeof descriptor === 'undefined') {
                Reflect.deleteProperty(prototype, 'transferControlToOffscreen');
            } else {
                Object.defineProperty(prototype, 'transferControlToOffscreen', descriptor);
            }
        }
    });
});
