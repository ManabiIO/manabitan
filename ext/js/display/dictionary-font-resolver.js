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

import {generateId} from '../core/utilities.js';
import {base64ToArrayBuffer} from '../data/array-buffer-util.js';
import {getCssUrlTokens} from '../data/css-url.js';
import {getFontMediaTypeFromFileName} from '../media/media-util.js';

/**
 * @typedef {{dictionary: string, path: string, mediaType: string, content: string}} FontMedia
 * @typedef {{getMedia: (targets: Array<{dictionary: string, path: string}>) => Promise<FontMedia[]>}} FontApi
 */
/** @typedef {{family: string, paths: string[], descriptors: FontFaceDescriptors}} Face */
/** @typedef {{source: string, css: string, names: Map<string, string>, faces: Face[]}} FontStyles */

/**
 * CSSOM serializes quoted names with double quotes. Keep commas inside names.
 * @param {string} value
 * @returns {string[]}
 */
function families(value) {
    return value.match(/"(?:[^"\\]|\\.)*"|[^,"]+/gu)?.map((part) => part.trim()).filter(Boolean) ?? [];
}

/**
 * @param {string} family
 * @returns {string}
 */
function key(family) {
    return family.replace(/^"|"$/gu, '').toLowerCase();
}

/**
 * @param {CSSStyleDeclaration} style
 * @param {Map<string, string>} names
 */
function scopeFamily(style, names) {
    const value = style.fontFamily;
    if (!value) { return; }
    const parts = families(value);
    if (!parts.some((part) => names.has(key(part)))) { return; }
    const scoped = parts.map((family) => names.get(key(family)) ?? family).join(', ');
    style.setProperty('font-family', scoped, style.getPropertyPriority('font-family'));
}

/**
 * Browser CSS nesting drops @font-face inside a dictionary selector. Read
 * the unscoped sheet first and give each local family a document-unique name.
 * @param {string} source
 * @returns {FontStyles}
 */
function compile(source) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(source);
    /** @type {Map<string, string>} */
    const names = new Map();
    /** @type {Face[]} */
    const faces = [];
    const rules = [...sheet.cssRules];
    for (const rule of rules) {
        if (rule instanceof CSSGroupingRule) {
            for (const child of rule.cssRules) { rules.push(child); }
        }
        if (!(rule instanceof CSSFontFaceRule)) { continue; }
        const {style} = rule;
        const name = key(style.getPropertyValue('font-family'));
        const paths = getCssUrlTokens(style.getPropertyValue('src'))
            .map(({path}) => path)
            .filter((path) => path.startsWith('mdict-media/') && getFontMediaTypeFromFileName(path) !== null);
        if (!name || paths.length === 0) { continue; }
        const family = names.get(name) ?? 'mdict-' + generateId(12);
        names.set(name, family);
        const descriptors = {
            style: style.getPropertyValue('font-style') || 'normal',
            weight: style.getPropertyValue('font-weight') || 'normal',
            stretch: style.getPropertyValue('font-stretch') || 'normal',
            unicodeRange: style.getPropertyValue('unicode-range') || 'U+0-10FFFF',
        };
        faces.push({family, paths, descriptors});
    }
    for (const rule of rules) {
        if (rule instanceof CSSStyleRule) { scopeFamily(rule.style, names); }
    }
    const css = names.size === 0 ? source : [...sheet.cssRules].map((rule) => rule.cssText).join('\n');
    return {source, css, names, faces};
}

export class DictionaryFontResolver {
    /** @param {FontApi} api */
    constructor(api) {
        /** @type {FontApi} */
        this._api = api;
        /** @type {Map<string, FontStyles>} */
        this._styles = new Map();
        /** @type {Map<Face, {font?: FontFace}>} */
        this._active = new Map();
    }

    /** @param {Array<{name: string, enabled: boolean, styles?: string}>} dictionaries */
    configure(dictionaries) {
        const previous = this._styles;
        this._styles = new Map();
        for (const {name, enabled, styles = ''} of dictionaries) {
            if (!enabled || !styles.includes('mdict-media/') || !/@font-face\b/iu.test(styles)) { continue; }
            const cached = previous.get(name);
            try {
                this._styles.set(name, cached?.source === styles ? cached : compile(styles));
            } catch {
                // Keep ordinary dictionary styling when the CSSOM is unavailable.
            }
        }
        for (const [name, styles] of previous) {
            if (this._styles.get(name) !== styles) {
                for (const face of styles.faces) { this._release(face); }
            }
        }
    }

    /**
     * @param {string} dictionary
     * @param {string} source
     * @returns {string}
     */
    getStyles(dictionary, source) {
        const styles = this._styles.get(dictionary);
        return styles?.source === source ? styles.css : source;
    }

    /** @param {HTMLElement} container */
    scopeInline(container) {
        if (this._styles.size === 0) { return; }
        for (const node of container.querySelectorAll('[style*="font"]')) {
            const dictionary = node.closest('[data-dictionary]')?.getAttribute('data-dictionary');
            const styles = dictionary ? this._styles.get(dictionary) : void 0;
            if (styles && node instanceof HTMLElement) { scopeFamily(node.style, styles.names); }
        }
    }

    /**
     * @param {Map<string, Set<string>>} activeFamilies
     * @returns {Promise<void>}
     */
    async resolve(activeFamilies) {
        /** @type {Array<() => Promise<void>>} */
        const pending = [];
        for (const [dictionary, {faces}] of this._styles) {
            const active = new Set();
            for (const value of activeFamilies.get(dictionary) ?? []) {
                for (const family of families(value)) { active.add(key(family)); }
            }
            for (const face of faces) {
                if (!active.has(face.family)) {
                    this._release(face);
                } else if (!this._active.has(face)) {
                    const owner = {};
                    this._active.set(face, owner);
                    pending.push(() => this._load(dictionary, face, owner));
                }
            }
        }
        // A family may consist of many subset files. Limit concurrent reads
        // and decodes, and let obsolete work drop before requesting its bytes.
        const queue = pending.values();
        const run = async () => {
            for (const load of queue) { await load(); }
        };
        await Promise.all(Array.from({length: Math.min(4, pending.length)}, run));
    }

    /** */
    clear() {
        for (const face of this._active.keys()) { this._release(face); }
    }

    /** @param {Face} face */
    _release(face) {
        const owner = this._active.get(face);
        if (owner?.font) { document.fonts.delete(owner.font); }
        this._active.delete(face);
    }

    /**
     * @param {string} dictionary
     * @param {Face} face
     * @param {{font?: FontFace}} owner
     */
    async _load(dictionary, face, owner) {
        for (const path of face.paths) {
            if (this._active.get(face) !== owner) { return; }
            try {
                const [media] = await this._api.getMedia([{dictionary, path}]);
                if (this._active.get(face) !== owner) { return; }
                if (media?.dictionary !== dictionary || media.path !== path || media.mediaType !== getFontMediaTypeFromFileName(path)) { continue; }
                const font = new FontFace(face.family, base64ToArrayBuffer(media.content), face.descriptors);
                await font.load();
                if (this._active.get(face) !== owner) { return; }
                document.fonts.add(font);
                owner.font = font;
                return;
            } catch {
                // Try the next bundled source if this font is missing or invalid.
            }
        }
        if (this._active.get(face) === owner) { this._active.delete(face); }
    }
}
