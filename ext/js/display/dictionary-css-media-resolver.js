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

import {base64ToArrayBuffer} from '../data/array-buffer-util.js';
import {getCssUrlTokens} from '../data/css-url.js';
import {deferPromise} from '../core/utilities.js';
import {DictionaryStylesheetResolver} from './dictionary-stylesheet-resolver.js';

const MDICT_MEDIA_PREFIX = 'mdict-media/';

/**
 * @param {string} css
 * @param {Set<string>} [activeBlobUrls]
 * @returns {string[]}
 */
export function getMdictMediaPathsFromCss(css, activeBlobUrls) {
    const paths = [];
    for (const {path} of getCssUrlTokens(css)) {
        if (path.startsWith(MDICT_MEDIA_PREFIX)) { paths.push(path); }
        if (path.startsWith('blob:')) { activeBlobUrls?.add(path); }
    }
    return paths;
}

/**
 * Computed URLs lose filename spelling (e.g. a space and a literal %20 have
 * the same URL). Retain all declared identities so rewriting can distinguish them.
 * @param {string} css
 * @param {string} baseUrl
 * @returns {Map<string, string[]>}
 */
export function getMdictMediaUrlPathMap(css, baseUrl) {
    /** @type {Map<string, string[]>} */
    const result = new Map();
    for (const path of getMdictMediaPathsFromCss(css)) {
        try {
            const url = new URL(path, baseUrl).href;
            const paths = result.get(url);
            if (typeof paths === 'undefined') {
                result.set(url, [path]);
            } else if (!paths.includes(path)) {
                paths.push(path);
            }
        } catch (_error) {
            // Invalid declarations cannot produce a computed URL.
        }
    }
    return result;
}

/**
 * @param {string} value
 * @param {string} baseUrl
 * @returns {string|null}
 */
export function getMdictMediaPathFromComputedUrl(value, baseUrl) {
    try {
        const url = new URL(value, baseUrl);
        const base = new URL(baseUrl);
        if (url.protocol !== base.protocol || url.host !== base.host) { return null; }
        const path = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
        return path.startsWith(MDICT_MEDIA_PREFIX) ? path : null;
    } catch (_error) {
        return null;
    }
}

/**
 * @param {string} css
 * @param {string} baseUrl
 * @param {Map<string, string[]>} [declaredPaths]
 * @param {Set<string>} [activeBlobUrls] Already resolved images still in use by this render.
 * @returns {string[]}
 */
export function getMdictMediaPathsFromComputedCss(css, baseUrl, declaredPaths, activeBlobUrls) {
    const result = [];
    for (const {path: value} of getCssUrlTokens(css)) {
        if (value.startsWith('blob:')) {
            activeBlobUrls?.add(value);
            continue;
        }
        if (typeof declaredPaths !== 'undefined') {
            try {
                const paths = declaredPaths.get(new URL(value, baseUrl).href);
                if (typeof paths !== 'undefined') {
                    for (const path of paths) { result.push(path); }
                    continue;
                }
            } catch (_error) {
                continue;
            }
        }
        const path = getMdictMediaPathFromComputedUrl(value, baseUrl);
        if (path !== null) { result.push(path); }
    }
    return result;
}

/**
 * @param {string} dictionary
 * @param {string} path
 * @returns {string}
 */
function getCacheKey(dictionary, path) {
    return JSON.stringify([dictionary, path]);
}

/**
 * Resolves dictionary-owned media referenced by imported CSS to blob URLs.
 * The resolver deliberately fetches only targets discovered from rendered
 * content; it does not preload every image in an MDD.
 */
export class DictionaryCssMediaResolver {
    /**
     * @param {{getMedia: (targets: Array<{dictionary: string, path: string}>) => Promise<Array<{dictionary: string, path: string, mediaType: string, content: string}>>}} api
     * @param {{createObjectURL?: typeof URL.createObjectURL, revokeObjectURL?: typeof URL.revokeObjectURL}} [urlApi]
     */
    constructor(api, urlApi = {}) {
        /** @type {{getMedia: (targets: Array<{dictionary: string, path: string}>) => Promise<Array<{dictionary: string, path: string, mediaType: string, content: string}>>}} */
        this._api = api;
        /** @type {DictionaryStylesheetResolver} */
        this.stylesheets = new DictionaryStylesheetResolver(api);
        /** @type {typeof URL.createObjectURL} */
        this._createObjectURL = urlApi.createObjectURL ?? ((blob) => URL.createObjectURL(blob));
        /** @type {typeof URL.revokeObjectURL} */
        this._revokeObjectURL = urlApi.revokeObjectURL ?? ((url) => { URL.revokeObjectURL(url); });
        /** @type {Map<string, {dictionary: string, path: string, url: string}>} */
        this._cache = new Map();
        /** @type {Map<string, {dictionary: string, promise: Promise<boolean>}>} */
        this._pending = new Map();
        /** @type {Set<string>|null} */
        this._enabledDictionaries = null;
    }

    /** @returns {boolean} Whether cached URLs were revoked. */
    clear() {
        this.stylesheets.clear();
        return this._retain(() => false);
    }

    /**
     * A new render can reference both original paths and shared URLs already
     * published in the stylesheet. Drop ownership of obsolete requests too.
     * @param {Array<{dictionary: string, path: string}>} targets
     * @param {Set<string>} activeBlobUrls
     * @returns {boolean} Whether cached URLs were revoked.
     */
    retainActive(targets, activeBlobUrls) {
        if (this._cache.size === 0 && this._pending.size === 0) { return false; }
        const keys = new Set(targets.map(({dictionary, path}) => getCacheKey(dictionary, path)));
        return this._retain((key, _dictionary, url) => keys.has(key) || (typeof url !== 'undefined' && activeBlobUrls.has(url)));
    }

    /**
     * Revoke cached objects belonging only to dictionaries which are no longer
     * enabled. A database refresh uses clear() because bytes can change while
     * retaining the same dictionary title and path.
     * @param {Array<{name: string, enabled: boolean, styles?: string}>} dictionaries
     */
    prune(dictionaries) {
        this.stylesheets.configure(dictionaries);
        const enabled = new Set(
            dictionaries
                .filter(({enabled: value}) => value)
                .map(({name}) => name),
        );
        this._enabledDictionaries = enabled;
        this._retain((_key, dictionary) => enabled.has(dictionary));
    }

    /**
     * @param {(key: string, dictionary: string, url?: string) => boolean} keep
     * @returns {boolean}
     */
    _retain(keep) {
        for (const [key, {dictionary}] of this._pending) {
            if (!keep(key, dictionary)) { this._pending.delete(key); }
        }
        const size = this._cache.size;
        for (const [key, {dictionary, url}] of this._cache) {
            if (keep(key, dictionary, url)) { continue; }
            this._revokeObjectURL(url);
            this._cache.delete(key);
        }
        return this._cache.size !== size;
    }

    /**
     * @param {Array<{dictionary: string, path: string}>} targets
     * @returns {Promise<boolean>} Whether new blob URLs were created.
     */
    async resolve(targets) {
        const missing = [];
        const seen = new Set();
        /** @type {Set<Promise<boolean>>} */
        const promises = new Set();
        for (const {dictionary, path} of targets) {
            if (!path.startsWith(MDICT_MEDIA_PREFIX)) { continue; }
            if (this._enabledDictionaries !== null && !this._enabledDictionaries.has(dictionary)) { continue; }
            const key = getCacheKey(dictionary, path);
            if (this._cache.has(key) || seen.has(key)) { continue; }
            seen.add(key);
            const pending = this._pending.get(key);
            if (typeof pending !== 'undefined') {
                promises.add(pending.promise);
            } else {
                missing.push({dictionary, path});
            }
        }
        if (missing.length > 0) {
            const deferred = /** @type {import('core').DeferredPromiseDetails<boolean>} */ (deferPromise());
            for (const {dictionary, path} of missing) {
                this._pending.set(getCacheKey(dictionary, path), {dictionary, promise: deferred.promise});
            }
            promises.add(deferred.promise);
            void this._loadMedia(missing, deferred.promise).then(deferred.resolve, deferred.reject);
        }

        // A rejection cannot leave another joined batch mutating the cache
        // after this request reports completion.
        const results = await Promise.allSettled(promises);
        let changed = false;
        for (const result of results) {
            if (result.status === 'rejected') { throw result.reason; }
            changed ||= result.value;
        }
        return changed;
    }

    /**
     * @param {Array<{dictionary: string, path: string}>} targets
     * @param {Promise<boolean>} owner
     * @returns {Promise<boolean>}
     */
    async _loadMedia(targets, owner) {
        const keys = new Set(targets.map(({dictionary, path}) => getCacheKey(dictionary, path)));
        /** @type {Map<string, {dictionary: string, path: string, url: string}>} */
        const staged = new Map();
        let changed = false;
        try {
            const results = await this._api.getMedia(targets);
            for (const {dictionary, path, mediaType, content} of results) {
                const key = getCacheKey(dictionary, path);
                if (!keys.has(key) || this._pending.get(key)?.promise !== owner || staged.has(key)) { continue; }
                const blob = new Blob([base64ToArrayBuffer(content)], {type: mediaType});
                const url = this._createObjectURL(blob);
                staged.set(key, {dictionary, path, url});
            }
            for (const [key, value] of staged) {
                if (this._pending.get(key)?.promise !== owner) { continue; }
                this._cache.set(key, value);
                staged.delete(key);
                changed = true;
            }
            return changed;
        } finally {
            // Failed batches and revoked ownership never publish partial URLs.
            for (const {url} of staged.values()) { this._revokeObjectURL(url); }
            for (const key of keys) {
                if (this._pending.get(key)?.promise === owner) { this._pending.delete(key); }
            }
        }
    }

    /**
     * @param {string} dictionary
     * @param {string} css
     * @returns {string}
     */
    rewriteStyles(dictionary, css) {
        const output = [];
        let lastIndex = 0;
        for (const {path, startIndex, endIndex} of getCssUrlTokens(css)) {
            if (!path.startsWith(MDICT_MEDIA_PREFIX)) { continue; }
            const cached = this._cache.get(getCacheKey(dictionary, path));
            if (typeof cached === 'undefined') { continue; }
            output.push(css.slice(lastIndex, startIndex), `url("${cached.url}")`);
            lastIndex = endIndex;
        }
        output.push(css.slice(lastIndex));
        return output.join('');
    }
}
