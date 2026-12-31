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
/** @typedef {{family: string, paths: string[], descriptors: FontFaceDescriptors, conditions: MediaQueryList[]}} Face */
/** @typedef {{source: string, css: string, names: Map<string, string>, facesByFamily: Map<string, Face[]>, queries: Map<string, MediaQueryList>, listener?: AbortController}} CompiledStyles */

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
 * Collect media conditions before nesting a dictionary's rules under its
 * selector. Browsers drop nested @font-face rules, so each local family
 * also needs a document-unique name and separately registered faces.
 * @param {string} source
 * @returns {CompiledStyles}
 */
function compile(source) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(source);
    /** @type {Map<string, string>} */
    const names = new Map();
    /** @type {Map<string, Face[]>} */
    const facesByFamily = new Map();
    /** @type {CSSStyleRule[]} */
    const styleRules = [];
    /** @type {Map<string, MediaQueryList>} */
    const queries = new Map();
    /** @type {Array<{rule: CSSRule, conditions: MediaQueryList[]}>} */
    const rules = [...sheet.cssRules].reverse().map((rule) => ({rule, conditions: []}));
    // Visit nested groups in place so faces keep stylesheet order.
    for (let item = rules.pop(); item; item = rules.pop()) {
        const {rule, conditions} = item;
        if (rule instanceof CSSStyleRule) { styleRules.push(rule); }
        if (rule instanceof CSSGroupingRule || (rule instanceof CSSStyleRule && rule.cssRules?.length > 0)) {
            if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) { continue; }
            let nested = conditions;
            if (rule instanceof CSSMediaRule) {
                const {conditionText} = rule;
                const query = queries.get(conditionText) ?? window.matchMedia(conditionText);
                queries.set(conditionText, query);
                nested = [...conditions, query];
            }
            for (let i = rule.cssRules.length - 1; i >= 0; --i) {
                rules.push({rule: rule.cssRules[i], conditions: nested});
            }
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
            sizeAdjust: style.getPropertyValue('size-adjust') || '100%',
            ascentOverride: style.getPropertyValue('ascent-override') || 'normal',
            descentOverride: style.getPropertyValue('descent-override') || 'normal',
            lineGapOverride: style.getPropertyValue('line-gap-override') || 'normal',
        };
        const faces = facesByFamily.get(family) ?? [];
        faces.push({family, paths, descriptors, conditions});
        facesByFamily.set(family, faces);
    }
    if (names.size > 0) {
        for (const rule of styleRules) { scopeFamily(rule.style, names); }
    }
    const css = names.size === 0 ? source : [...sheet.cssRules].map((rule) => rule.cssText).join('\n');
    return {source, css, names, facesByFamily, queries};
}

export class DictionaryStylesheetResolver {
    /** @param {FontApi} api */
    constructor(api) {
        /** @type {FontApi} */
        this._api = api;
        /** @type {Map<string, CompiledStyles>} */
        this._styles = new Map();
        /** @type {boolean} */
        this._hasFonts = false;
        /** @type {Map<Face, {font?: FontFace}>} */
        this._active = new Map();
    }

    /** @param {Array<{name: string, enabled: boolean, styles?: string}>} dictionaries */
    configure(dictionaries) {
        const previous = this._styles;
        this._styles = new Map();
        for (const {name, enabled, styles = ''} of dictionaries) {
            if (!enabled || !styles.includes('mdict-media/') || !/@(?:font-face|media)\b/iu.test(styles)) { continue; }
            const cached = previous.get(name);
            try {
                this._styles.set(name, cached?.source === styles ? cached : compile(styles));
            } catch {
                // Keep ordinary dictionary styling when the CSSOM is unavailable.
            }
        }
        this._hasFonts = [...this._styles.values()].some(({names}) => names.size > 0);
        for (const [name, styles] of previous) {
            if (this._styles.get(name) !== styles) {
                styles.listener?.abort();
                for (const faces of styles.facesByFamily.values()) {
                    for (const face of faces) { this._release(face); }
                }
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
        if (!this._hasFonts) { return; }
        for (const node of container.querySelectorAll('[style*="font"]')) {
            const dictionary = node.closest('[data-dictionary]')?.getAttribute('data-dictionary');
            const styles = dictionary ? this._styles.get(dictionary) : void 0;
            if (styles && node instanceof HTMLElement) { scopeFamily(node.style, styles.names); }
        }
    }

    /**
     * @param {Map<string, Set<string>>} activeStyles Rendered dictionaries and their computed font families.
     * @param {() => void} [onMediaChange]
     * @returns {Promise<void>}
     */
    async resolve(activeStyles, onMediaChange) {
        /** @type {Array<() => Promise<void>>} */
        const pending = [];
        for (const [dictionary, styles] of this._styles) {
            styles.listener?.abort();
            const active = new Set();
            for (const value of activeStyles.get(dictionary) ?? []) {
                for (const family of families(value)) { active.add(key(family)); }
            }
            // A media change can activate a new image or font even if no
            // resources matched when the definition was first rendered.
            if (activeStyles.has(dictionary) && styles.queries.size > 0 && onMediaChange) {
                styles.listener = new AbortController();
                for (const query of styles.queries.values()) {
                    query.addEventListener('change', onMediaChange, {signal: styles.listener.signal});
                }
            }
            for (const [family, faces] of styles.facesByFamily) {
                let remaining = 0;
                for (const face of faces) {
                    if (!active.has(family) || !face.conditions.every((query) => query.matches)) {
                        this._release(face);
                    } else if (!this._active.has(face)) {
                        const owner = {};
                        this._active.set(face, owner);
                        ++remaining;
                        pending.push(async () => {
                            await this._load(dictionary, face, owner);
                            if (--remaining === 0) { this._publish(faces); }
                        });
                    }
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
        for (const styles of this._styles.values()) { styles.listener?.abort(); }
        for (const face of this._active.keys()) { this._release(face); }
    }

    /**
     * The last matching face wins. Register decoded faces in source order,
     * reinserting only the suffix after a newly active media rule.
     * @param {Face[]} faces
     */
    _publish(faces) {
        let inserting = false;
        for (const face of faces) {
            const font = this._active.get(face)?.font;
            if (!font) { continue; }
            if (document.fonts.has(font)) {
                if (!inserting) { continue; }
                document.fonts.delete(font);
            }
            document.fonts.add(font);
            inserting = true;
        }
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
                owner.font = font;
                return;
            } catch {
                // Try the next bundled source if this font is missing or invalid.
            }
        }
        if (this._active.get(face) === owner) { this._active.delete(face); }
    }
}
