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

import {getMdictMediaPathsFromComputedCss, getMdictMediaPathsFromCss, getMdictMediaUrlPathMap} from './dictionary-css-media-resolver.js';

const IMAGE_BEARING_PROPERTIES = [
    'background-image',
    'border-image-source',
    'list-style-image',
    'mask-image',
    '-webkit-mask-image',
    'mask-border-source',
    '-webkit-mask-box-image-source',
    'content',
    'cursor',
    'filter',
    'clip-path',
    'shape-outside',
];

/**
 * Delegate only the interactions that can change resources in a rendered
 * dictionary. Capture toggle because it does not bubble. Paired enter/leave
 * events should cause one style read after the browser applies the new state.
 * @param {HTMLElement} container
 * @param {Array<{name: string, styles?: string}>} dictionaries
 * @param {Map<string, Set<string>>} activeStyles
 * @param {import('../core/event-listener-collection.js').EventListenerCollection} listeners
 * @param {() => void} refresh
 */
export function watchDictionaryCssInteractions(container, dictionaries, activeStyles, listeners, refresh) {
    if (activeStyles.size === 0) { return; }
    /** @type {Map<string, Set<string>>} */
    const owners = new Map();
    for (const {name, styles = ''} of dictionaries) {
        if (!activeStyles.has(name)) { continue; }
        const events = [];
        if (/:open\b|\[\s*open\b/iu.test(styles)) { events.push('toggle'); }
        if (/:focus\b/iu.test(styles)) { events.push('focusin', 'focusout'); }
        if (/:hover\b/iu.test(styles)) { events.push('pointerover', 'pointerout'); }
        for (const type of events) {
            const names = owners.get(type) ?? new Set();
            names.add(name);
            owners.set(type, names);
        }
    }
    let pending = false;
    for (const [type, names] of owners) {
        listeners.addEventListener(container, type, (/** @type {Event} */ event) => {
            if (pending || !(event.target instanceof Element)) { return; }
            const name = event.target.closest('[data-dictionary]')?.getAttribute('data-dictionary');
            if (!name || !names.has(name)) { return; }
            pending = true;
            requestAnimationFrame(() => {
                pending = false;
                refresh();
            });
        }, true);
    }
}

/**
 * Discover active resources without fetching bytes or mutating the display.
 * @param {HTMLElement} container
 * @param {Array<{name: string, enabled: boolean, styles?: string}>} dictionaries
 * @param {string} baseUrl
 * @returns {{activeStyles: Map<string, Set<string>>, targets: Array<{dictionary: string, path: string}>, activeBlobUrls: Set<string>, inlineStyleElements: Array<{element: HTMLElement, dictionary: string}>}}
 */
export function collectDictionaryCssMediaTargets(container, dictionaries, baseUrl) {
    /** @type {Map<string, Set<string>>} */
    const activeStyles = new Map();
    /** @type {Map<string, {styles: string, pseudoElements: Array<string|null>, families?: Set<string>}>} */
    const dictionariesWithMediaStyles = new Map();
    for (const {name, enabled, styles = ''} of dictionaries) {
        if (!enabled || !styles.includes('mdict-media/')) { continue; }
        // Only request extra computed styles when the dictionary uses them.
        // These pseudo-elements can provide their own image or background.
        const pseudoElements = [null, '::before', '::after'];
        if (/::marker\b/iu.test(styles)) { pseudoElements.push('::marker'); }
        if (/:first-letter\b/iu.test(styles)) { pseudoElements.push('::first-letter'); }
        if (/:first-line\b/iu.test(styles)) { pseudoElements.push('::first-line'); }
        /** @type {Set<string>|undefined} */
        const families = /@font-face\b/iu.test(styles) ? new Set() : void 0;
        dictionariesWithMediaStyles.set(name, {styles, pseudoElements, families});
    }
    /** @type {Map<string, Map<string, string[]>>} */
    const declaredMediaPaths = new Map();
    /** @type {Array<{element: HTMLElement, dictionary: string}>} */
    const inlineStyleElements = [];
    /** @type {Array<{dictionary: string, path: string}>} */
    const targets = [];
    /** @type {Set<string>} */
    const activeBlobUrls = new Set();
    const targetKeys = new Set();
    /**
     * @param {string} dictionary
     * @param {string} path
     */
    const addTarget = (dictionary, path) => {
        const key = JSON.stringify([dictionary, path]);
        if (targetKeys.has(key)) { return; }
        targetKeys.add(key);
        targets.push({dictionary, path});
    };
    for (const element of /** @type {NodeListOf<HTMLElement>} */ (container.querySelectorAll('[data-sc-tag], [data-sc-id], [data-sc-class], [style*="mdict-media/"], [style*="blob:"]'))) {
        const dictionaryContainer = /** @type {HTMLElement|null} */ (element.closest('[data-dictionary]'));
        const dictionary = dictionaryContainer?.dataset.dictionary;
        if (typeof dictionary !== 'string' || dictionary.length === 0) { continue; }
        const inlineCss = element.style.cssText;
        // Inline declarations are rewritten in place. Keep their blobs alive
        // even while a media rule temporarily overrides the computed value.
        if (inlineCss.includes('mdict-media/') || inlineCss.includes('blob:')) {
            const paths = getMdictMediaPathsFromCss(inlineCss, activeBlobUrls);
            if (paths.length > 0) { inlineStyleElements.push({element, dictionary}); }
            for (const path of paths) { addTarget(dictionary, path); }
        }
        const mediaStyles = dictionariesWithMediaStyles.get(dictionary);
        if (typeof mediaStyles === 'undefined') { continue; }
        if (!activeStyles.has(dictionary)) { activeStyles.set(dictionary, mediaStyles.families ?? new Set()); }
        for (const pseudoElement of mediaStyles.pseudoElements) {
            const style = getComputedStyle(element, pseudoElement);
            if (mediaStyles.families && style.fontFamily) { mediaStyles.families.add(style.fontFamily); }
            for (const property of IMAGE_BEARING_PROPERTIES) {
                const value = style.getPropertyValue(property);
                const hasPaths = value.includes('mdict-media/');
                if (!hasPaths && !value.includes('blob:')) { continue; }
                let declaredPaths = declaredMediaPaths.get(dictionary);
                if (hasPaths && typeof declaredPaths === 'undefined') {
                    declaredPaths = getMdictMediaUrlPathMap(mediaStyles.styles, baseUrl);
                    declaredMediaPaths.set(dictionary, declaredPaths);
                }
                for (const path of getMdictMediaPathsFromComputedCss(value, baseUrl, declaredPaths, activeBlobUrls)) { addTarget(dictionary, path); }
            }
        }
    }
    return {targets, activeBlobUrls, inlineStyleElements, activeStyles};
}
