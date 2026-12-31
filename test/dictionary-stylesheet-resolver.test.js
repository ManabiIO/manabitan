/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {afterEach, expect, test, vi} from 'vitest';
import {DictionaryCssMediaResolver} from '../ext/js/display/dictionary-css-media-resolver.js';
import {getFontMediaTypeFromFileName} from '../ext/js/media/media-util.js';

const path = 'mdict-media/icons.woff2';
const styles = '@font-face { font-family: Icons; src: url("mdict-media/icons.woff2") }';
const dictionaries = ['A', 'B'].map((name) => ({name, enabled: true, styles}));

/**
 * @param {string} dictionary
 * @returns {{dictionary: string, path: string, mediaType: string, content: string}}
 */
function media(dictionary) {
    return {dictionary, path, mediaType: 'font/woff2', content: 'AQID'};
}

// Exercise ownership independently from the browser's CSS and font parsers.
// The extension test covers real CSSOM, WOFF decoding and glyph metrics.
function setup(/** @type {EventTarget|null} */ mediaQuery = null, secondFace = false) {
    class FaceRule {
        constructor(sizeAdjust = '50%') {
            const properties = new Map([
                ['size-adjust', sizeAdjust],
                ['font-family', '"Icons"'],
                ['src', 'url("https://example.test/external.woff"),url("mdict-media/other.png"),url("' + path + '")'],
            ]);
            this.style = {getPropertyValue: (/** @type {string} */ name) => properties.get(name) ?? ''};
        }
    }
    class StyleRule {
        constructor() {
            this.style = {
                fontFamily: 'icons, sans-serif',
                getPropertyPriority: () => '',
                setProperty: (/** @type {string} */ _name, /** @type {string} */ value) => { this.style.fontFamily = value; },
            };
        }

        get cssText() { return this.style.fontFamily; }
    }
    class GroupRule {}
    class MediaRule extends GroupRule {
        constructor() {
            super();
            this.conditionText = 'screen';
            this.cssRules = [new FaceRule()];
        }
    }
    vi.stubGlobal('window', {matchMedia: () => mediaQuery});
    vi.stubGlobal('CSSMediaRule', MediaRule);
    vi.stubGlobal('CSSSupportsRule', class extends GroupRule {});
    vi.stubGlobal('CSSStyleSheet', class {
        constructor() {
            this.cssRules = [new StyleRule(), mediaQuery ? new MediaRule() : new FaceRule()];
            if (secondFace) { this.cssRules.push(new FaceRule('80%')); }
        }

        /** @param {string} source */
        replaceSync(source) {
            if (!source.includes('@font-face')) {
                for (const rule of this.cssRules) {
                    if (rule instanceof MediaRule) { rule.cssRules = []; }
                }
            }
        }
    });
    vi.stubGlobal('CSSFontFaceRule', FaceRule);
    vi.stubGlobal('CSSGroupingRule', GroupRule);
    vi.stubGlobal('CSSStyleRule', StyleRule);
    const load = vi.fn().mockResolvedValue(void 0);
    const fonts = new Set();
    vi.stubGlobal('document', {fonts});
    vi.stubGlobal('FontFace', class {
        /**
         * @param {string} name
         * @param {ArrayBuffer} _source
         * @param {{sizeAdjust: string}} descriptors
         */
        constructor(name, _source, descriptors) {
            this.family = name;
            this.sizeAdjust = descriptors.sizeAdjust;
            this.load = load;
        }
    });
    /**
     * @param {Array<{dictionary: string, path: string}>} targets
     * @returns {Promise<ReturnType<typeof media>[]>}
     */
    async function read(targets) { return [media(targets[0].dictionary)]; }
    const getMedia = vi.fn(read);
    const resolver = new DictionaryCssMediaResolver({getMedia});
    resolver.prune(dictionaries);
    /**
     * @param {string} name
     * @returns {string}
     */
    const family = (name) => resolver.stylesheets.getStyles(name, styles).split(',')[0];
    const active = new Map(dictionaries.map(({name}) => [name, new Set([family(name) + ', sans-serif'])]));
    return {resolver, fonts, active, family, getMedia, load};
}

afterEach(() => { vi.unstubAllGlobals(); });

test('equal family names resolve separately, reuse loaded fonts and retire only inactive dictionaries', async () => {
    const {resolver, fonts, active, family, getMedia} = setup();
    expect(family('A')).not.toBe(family('B'));
    await resolver.stylesheets.resolve(active);
    expect(getMedia.mock.calls).toEqual([[[{dictionary: 'A', path}]], [[{dictionary: 'B', path}]]]);
    expect([...fonts]).toMatchObject([{family: family('A')}, {family: family('B')}]);
    resolver.prune(dictionaries);
    await resolver.stylesheets.resolve(active);
    expect(getMedia).toHaveBeenCalledTimes(2);
    resolver.prune([dictionaries[1]]);
    expect([...fonts]).toMatchObject([{family: family('B')}]);
    await resolver.stylesheets.resolve(new Map());
    expect(fonts.size).toBe(0);
});

test('inactive faces skip reads and media listeners retire on replacement, disable and clear', async () => {
    const query = Object.assign(new EventTarget(), {matches: false});
    const {resolver, active, getMedia, fonts} = setup(query);
    active.delete('B');
    const previous = vi.fn();
    const current = vi.fn();
    await resolver.stylesheets.resolve(active, previous);
    await resolver.stylesheets.resolve(active, current);
    expect(getMedia).not.toHaveBeenCalled();
    query.matches = true;
    query.dispatchEvent(new Event('change'));
    expect(previous).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledOnce();
    await resolver.stylesheets.resolve(active, current);
    expect(fonts.size).toBe(1);
    resolver.prune([dictionaries[1]]);
    query.dispatchEvent(new Event('change'));
    expect(current).toHaveBeenCalledOnce();
    expect(fonts.size).toBe(0);
    resolver.prune(dictionaries);
    await resolver.stylesheets.resolve(active, current);
    resolver.clear();
    query.dispatchEvent(new Event('change'));
    expect(current).toHaveBeenCalledOnce();
    expect(fonts.size).toBe(0);
});

test('an image-only result listens for media changes until it leaves the display', async () => {
    const query = Object.assign(new EventTarget(), {matches: false});
    const {resolver, getMedia} = setup(query);
    const onChange = vi.fn();
    const imageStyles = '@media screen { .art { background: url(mdict-media/art.png) } }';
    resolver.prune([{name: 'A', enabled: true, styles: imageStyles}]);
    await resolver.stylesheets.resolve(new Map([['A', new Set()]]), onChange);
    query.dispatchEvent(new Event('change'));
    expect(onChange).toHaveBeenCalledOnce();
    await resolver.stylesheets.resolve(new Map(), onChange);
    query.dispatchEvent(new Event('change'));
    expect(onChange).toHaveBeenCalledOnce();
    expect(getMedia).not.toHaveBeenCalled();
});

test('competing faces keep stylesheet order when the first nested face finishes last', async () => {
    const query = Object.assign(new EventTarget(), {matches: true});
    const {resolver, active, getMedia, fonts, load} = setup(query, true);
    active.delete('B');
    const delayed = Promise.withResolvers();
    load.mockReturnValueOnce(delayed.promise);
    const loading = resolver.stylesheets.resolve(active);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(2);
    delayed.resolve(void 0);
    await loading;
    expect([...fonts]).toMatchObject([{sizeAdjust: '50%'}, {sizeAdjust: '80%'}]);
    query.matches = false;
    await resolver.stylesheets.resolve(active);
    expect([...fonts]).toMatchObject([{sizeAdjust: '80%'}]);
    query.matches = true;
    await resolver.stylesheets.resolve(active);
    expect([...fonts]).toMatchObject([{sizeAdjust: '50%'}, {sizeAdjust: '80%'}]);
    expect(getMedia).toHaveBeenCalledTimes(3);
});

test.each(['retrieval', 'decode'])('late %s cannot publish after the same face is reloaded', async (stage) => {
    const {resolver, fonts, active, getMedia, load} = setup();
    active.delete('B');
    /** @type {PromiseWithResolvers<ReturnType<typeof media>[]>} */
    const stale = Promise.withResolvers();
    if (stage === 'retrieval') {
        getMedia.mockReturnValueOnce(stale.promise);
    } else {
        load.mockReturnValueOnce(stale.promise);
    }
    const obsolete = resolver.stylesheets.resolve(active);
    await Promise.resolve();
    if (stage === 'decode') { expect(load).toHaveBeenCalledOnce(); }
    resolver.clear();
    await resolver.stylesheets.resolve(active);
    const current = [...fonts];
    expect(current).toHaveLength(1);
    stale.resolve([media('A')]);
    await obsolete;
    expect([...fonts]).toEqual(current);
    resolver.clear();
    expect(fonts.size).toBe(0);
});

test('a mismatched response and a failed font can be retried without affecting other entries', async () => {
    const {resolver, fonts, active, getMedia, load} = setup();
    active.delete('B');
    getMedia.mockResolvedValueOnce([media('B')]);
    load.mockRejectedValueOnce(new Error('Invalid font'));
    await resolver.stylesheets.resolve(active);
    expect(load).not.toHaveBeenCalled();
    await resolver.stylesheets.resolve(active);
    expect(fonts.size).toBe(0);
    await resolver.stylesheets.resolve(active);
    expect(fonts.size).toBe(1);
    resolver.prune([{...dictionaries[0], styles: ''}]);
    expect(fonts.size).toBe(0);
});

test('only local font file types are classified as fonts', () => {
    expect(['font.WOFF', 'font.woff2', '字.TTF', 'font.otf', 'font.woff.png', 'font.woff/other'].map(getFontMediaTypeFromFileName))
        .toEqual(['font/woff', 'font/woff2', 'font/ttf', 'font/otf', null, null]);
});
