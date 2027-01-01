/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import {afterEach, describe, expect, test, vi} from 'vitest';
import {DOMParser} from '../ext/lib/linkedom.js';
import {DictionaryImportController} from '../ext/js/pages/settings/dictionary-import-controller.js';

class DownloadRequest {
    /** @type {DownloadRequest[]} */
    static instances = [];
    /** @type {'event'|'silent'|'throw'} */
    static abortBehavior = 'event';

    constructor() {
        DownloadRequest.instances.push(this);
        /** @type {Function|null} */
        this.onload = null;
        /** @type {Function|null} */
        this.onerror = null;
        /** @type {Function|null} */
        this.onabort = null;
        /** @type {Function|null} */
        this.ontimeout = null;
        /** @type {Function|null} */
        this.onprogress = null;
        this.status = 200;
        this.response = new Uint8Array([0, 128, 255]).buffer;
        this.open = vi.fn();
        this.send = vi.fn();
        this.getResponseHeader = vi.fn(() => 'application/zip');
        this.abort = vi.fn(() => {
            if (DownloadRequest.abortBehavior === 'throw') { throw new Error('Abort failed'); }
            if (DownloadRequest.abortBehavior === 'event') { this.onabort?.(); }
        });
    }
}

function createController() {
    return /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    DownloadRequest.instances = [];
    DownloadRequest.abortBehavior = 'event';
});

describe('settings dictionary download cancellation', () => {
    test.each(['event', 'silent', 'throw'])('cancellation settles without depending on XHR abort behavior: %s', async (behavior) => {
        DownloadRequest.abortBehavior = /** @type {'event'|'silent'|'throw'} */ (behavior);
        vi.stubGlobal('XMLHttpRequest', DownloadRequest);
        const controller = createController();
        const abortController = new AbortController();
        const removeListener = vi.spyOn(abortController.signal, 'removeEventListener');
        const error = new Error('Download owner cancelled');
        const pending = Reflect.get(controller, '_downloadDictionaryFileViaXhr').call(controller, 'https://example.com/dictionary.zip', 120_000, vi.fn(), abortController.signal)
            .then((value) => ({value, error: null}), (reason) => ({value: null, error: reason}));
        const request = DownloadRequest.instances[0];
        const staleLoad = request.onload;
        abortController.abort(error);
        await Promise.resolve();
        const detached = request.onload === null;
        // Drain the old implementation as well, so the red test fails instead of hanging.
        if (!detached) { request.onload?.(); }
        const result = await pending;
        expect(detached).toBe(true);
        expect(result.error).toBe(error);
        expect(request.abort).toHaveBeenCalledOnce();
        expect(removeListener).toHaveBeenCalledOnce();
        expect([request.onload, request.onerror, request.onabort, request.ontimeout, request.onprogress]).toEqual([null, null, null, null, null]);
        staleLoad?.();
        expect(await pending).toBe(result);
    });

    test.each(['success', 'http', 'empty', 'network', 'timeout'])('a %s exit removes handlers and does not abort a later operation', async (outcome) => {
        vi.stubGlobal('XMLHttpRequest', DownloadRequest);
        const controller = createController();
        const abortController = new AbortController();
        const removeListener = vi.spyOn(abortController.signal, 'removeEventListener');
        const pending = Reflect.get(controller, '_downloadDictionaryFileViaXhr').call(controller, 'https://example.com/dictionary.zip', 120_000, vi.fn(), abortController.signal)
            .then((value) => ({value, error: null}), (error) => ({value: null, error}));
        const request = DownloadRequest.instances[0];
        if (outcome === 'http') { request.status = 503; }
        if (outcome === 'empty') { request.response = new ArrayBuffer(0); }
        if (outcome === 'network') {
            request.onerror?.();
        } else if (outcome === 'timeout') {
            request.ontimeout?.();
        } else {
            request.onload?.();
        }
        const result = await pending;
        if (outcome === 'success') {
            expect(result.error).toBeNull();
            if (result.value === null) { throw new Error('Expected downloaded file'); }
            expect(result.value.name).toBe('dictionary.zip');
            expect(new Uint8Array(await result.value.arrayBuffer())).toEqual(new Uint8Array([0, 128, 255]));
        } else {
            expect(result.error).toBeInstanceOf(Error);
        }
        expect(removeListener).toHaveBeenCalledOnce();
        expect([request.onload, request.onerror, request.onabort, request.ontimeout, request.onprogress]).toEqual([null, null, null, null, null]);
        abortController.abort();
        expect(request.abort).not.toHaveBeenCalled();
    });
});

describe('settings dictionary unused response cleanup', () => {
    test.each(['success', 'reject', 'pending'])('HTTP errors cancel the body without waiting for cancellation: %s', async (outcome) => {
        const cancel = vi.fn(() => {
            if (outcome === 'reject') { throw new Error('Body cancellation failed'); }
            if (outcome === 'pending') { return new Promise(() => {}); }
        });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({cancel}), {status: 503})));
        const controller = createController();
        await expect(Reflect.get(controller, '_createImportSourceFromUrl').call(controller, 'https://example.com/download', 120_000, vi.fn(), new AbortController().signal)).rejects.toThrow('status=503');
        expect(cancel).toHaveBeenCalledOnce();
    });

    test.each([
        [503, 'text/html', false],
        [200, 'application/octet-stream', false],
        [200, 'application/octet-stream', true],
    ])('optional MDX listing cancels an unused response (%s, %s, cancel rejects: %s)', async (status, contentType, cancelRejects) => {
        const cancel = vi.fn(() => {
            if (cancelRejects) { throw new Error('Body cancellation failed'); }
        });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({cancel}), {status, headers: {'Content-Type': contentType}})));
        const controller = createController();
        await expect(Reflect.get(controller, '_getMdxListingForUrl').call(controller, 'https://example.com/dictionary.mdx', 'dictionary.mdx', new AbortController().signal)).resolves.toBeNull();
        expect(cancel).toHaveBeenCalledOnce();
    });

    test('a valid optional listing is consumed and parsed instead of cancelled', async () => {
        const response = new Response('<html>directory</html>', {headers: {'Content-Type': 'text/html'}});
        const cancel = vi.spyOn(/** @type {ReadableStream} */ (response.body), 'cancel');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
        const controller = createController();
        const listing = {mdxLink: {url: 'https://example.com/dictionary.mdx', fileName: 'dictionary.mdx'}, mddLinks: []};
        const parse = vi.fn().mockReturnValue(listing);
        Reflect.set(controller, '_parseMdxListingDocument', parse);
        await expect(Reflect.get(controller, '_getMdxListingForUrl').call(controller, listing.mdxLink.url, listing.mdxLink.fileName, new AbortController().signal)).resolves.toBe(listing);
        expect(parse).toHaveBeenCalledExactlyOnceWith('https://example.com/', '<html>directory</html>', 'dictionary.mdx', listing.mdxLink.url);
        expect(cancel).not.toHaveBeenCalled();
    });
});

describe('dictionary update downloads without a service worker', () => {
    test('routes named MDX updates through companion discovery and keeps ZIPs in the background', async () => {
        vi.stubGlobal('navigator', {});
        const controller = createController();
        const url = 'https://example.test/Word%2EMDX?rev=2#top';
        const zip = 'https://example.test/Other.zip';
        const source = {type: /** @type {const} */ ('mdx'), mdxFile: new File(['definitions'], 'Word.MDX'), mddFiles: [new File(['image'], 'Word.mdd')]};
        const download = vi.spyOn(controller, '_createImportSourceFromUrl').mockResolvedValue(source);
        const progress = vi.fn();
        const sources = controller._getUrlImportSources([zip, url, zip], progress);
        try {
            expect((await sources.next()).value).toEqual({downloadUrl: zip});
            expect((await sources.next()).value).toEqual(source);
            expect((await sources.next()).value).toEqual({downloadUrl: zip});
            expect((await sources.next()).done).toBe(true);
            expect(download).toHaveBeenCalledExactlyOnceWith(url, 120_000, progress, expect.any(AbortSignal));
        } finally {
            await sources.return();
        }
    });

    test('rejects standalone MDD updates before the ZIP importer is called', async () => {
        vi.stubGlobal('navigator', {});
        const sources = createController()._getUrlImportSources(['https://example.test/Word%2EmDd?rev=2'], vi.fn());
        await expect(sources.next()).rejects.toThrow('MDD resources cannot be imported alone');
    });
});

describe('settings MDX directory redirects', () => {
    test('mixed byte escapes do not hide the dictionary extension or change the requested URL', async () => {
        vi.stubGlobal('DOMParser', DOMParser);
        vi.stubGlobal('XMLHttpRequest', DownloadRequest);
        const base = 'https://example.com/sets/';
        const url = base + 'Book%FF%20%E7%8C%AB%2Emdx';
        const html = '<a href="Book%FF%20%E7%8C%AB%2Emdx">book</a><a href="Book%25FF%20%E7%8C%AB.mdd">media</a>';
        const fetch = vi.fn(async () => new Response(html, {headers: {'Content-Type': 'text/html'}}));
        vi.stubGlobal('fetch', fetch);
        const controller = createController();
        const resources = vi.spyOn(controller, '_downloadListingFiles').mockResolvedValue([]);
        const signal = new AbortController().signal;
        const progress = vi.fn();
        const task = controller._createImportSourceFromUrl(url, 120_000, progress, signal);
        const request = DownloadRequest.instances[0];
        request?.onload?.();
        const source = await task;
        expect(source).toMatchObject({type: 'mdx', mdxFile: {name: 'Book%FF 猫.mdx'}});
        expect(request.open).toHaveBeenCalledWith('GET', url, true);
        expect(fetch).toHaveBeenCalledExactlyOnceWith(base, {signal});
        expect(resources).toHaveBeenCalledExactlyOnceWith([{url: base + 'Book%25FF%20%E7%8C%AB.mdd', fileName: 'Book%FF 猫.mdd'}], 120_000, progress, signal);
    });

    test.each([
        ['old.zip', 'New.MDX', 'mdx'],
        ['old.mdx', 'New.ZIP', 'zip'],
    ])('dispatches %s to the importer for the delivered %s exactly once', async (original, delivered, type) => {
        vi.stubGlobal('XMLHttpRequest', DownloadRequest);
        const controller = createController();
        const listing = vi.spyOn(controller, '_getMdxListingForUrl').mockResolvedValue(null);
        const url = 'https://cdn.example.com/latest/' + delivered;
        const signal = new AbortController().signal;
        const task = controller._createImportSourceFromUrl('https://example.com/' + original, 120_000, vi.fn(), signal);
        const request = DownloadRequest.instances[0];
        Reflect.set(request, 'responseURL', url);
        request.onload?.();
        const source = await task;
        expect(source.type).toBe(type);
        const file = source.type === 'zip' ? source.file : source.mdxFile;
        expect(file.name).toBe(delivered);
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(Uint8Array.of(0, 128, 255));
        expect(DownloadRequest.instances).toHaveLength(1);
        if (type === 'mdx') {
            expect(listing).toHaveBeenCalledExactlyOnceWith(url, delivered, signal);
        } else {
            expect(listing).not.toHaveBeenCalled();
        }
    });

    test.each([
        {selected: '?rev=2', listed: '?rev=1', count: 0},
        {selected: '?rev=2#download', listed: '?rev=2#preview', count: 1},
        {selected: '?rev=2', listed: '', count: 1},
        {selected: '', listed: '?rev=2', count: 1},
    ])('a direct MDX "$selected" uses a single listed MDX "$listed" only when queries are compatible', async ({selected, listed, count}) => {
        vi.stubGlobal('DOMParser', DOMParser);
        const controller = createController();
        const html = `<a href="Book.mdx${listed}">book</a><a href="Book.mdd">media</a>`;
        vi.stubGlobal('fetch', vi.fn(async () => new Response(html, {headers: {'Content-Type': 'text/html'}})));
        const download = vi.spyOn(controller, '_downloadListingFiles').mockResolvedValue([new File(['media'], 'Book.mdd')]);
        const url = `https://example.com/sets/Book.mdx${selected}`;
        const source = await controller._attachMdxCompanions(url, new File(['definitions'], 'Book.mdx'), 120_000, vi.fn(), new AbortController().signal);
        expect(download).toHaveBeenCalledTimes(count);
        expect(source.mddFiles).toHaveLength(count);
    });

    test('a query-only MDX redirect cannot retain the original revision’s listed resources', async () => {
        vi.stubGlobal('DOMParser', DOMParser);
        vi.stubGlobal('XMLHttpRequest', DownloadRequest);
        const controller = createController();
        const base = 'https://example.com/sets/';
        const html = '<a href="Book.mdx?rev=1">book</a><a href="Book.mdd?rev=1">media</a>';
        vi.stubGlobal('fetch', vi.fn(async () => new Response(html, {headers: {'Content-Type': 'text/html'}})));
        const download = vi.spyOn(controller, '_downloadListingFiles').mockResolvedValue([]);
        const task = controller._downloadMdxImportSourceFromListing({
            mdxLink: {url: base + 'Book.mdx?rev=1', fileName: 'Book.mdx'},
            mddLinks: [{url: base + 'Book.mdd?rev=1', fileName: 'Book.mdd'}],
        }, 120_000, vi.fn(), new AbortController().signal);
        const request = DownloadRequest.instances[0];
        Reflect.set(request, 'responseURL', base + 'Book.mdx?rev=2');
        request.onload?.();
        await expect(task).resolves.toMatchObject({type: 'mdx', mddFiles: []});
        expect(download).not.toHaveBeenCalled();
    });

    test('an explicit query selects the matching MDX link without guessing between MDD files', async () => {
        vi.stubGlobal('DOMParser', DOMParser);
        const controller = createController();
        const directory = 'https://example.com/sets/';
        const html = '<a href="Book.mdx">preview</a><a href="Book.mdx?download=1#note">download</a><a href="Book.mdd">media</a>';
        vi.stubGlobal('fetch', vi.fn(async () => new Response(html, {headers: {'Content-Type': 'text/html'}})));
        const signal = new AbortController().signal;
        const url = directory + 'Book.mdx?download=1';
        const listing = await controller._getMdxListingForUrl(url + '#other', 'Book.mdx', signal);
        expect(listing?.mdxLink.url).toBe(url);
        expect(listing?.mddLinks.map(({fileName}) => fileName)).toEqual(['Book.mdd']);
        expect(await controller._getMdxListingForUrl(directory + 'Book.mdx?download=2', 'Book.mdx', signal)).toBeNull();
        expect(controller._parseMdxListingDocument(directory, html, null)).toBeNull();
        expect(() => controller._parseMdxListingDocument(directory, html + '<a href="Book.mdd?v=2">other</a>', 'Book.mdx', url)).toThrow('Ambiguous MDD');
    });

    test.each([
        ['https://example.com/new/Book.mdx', 'https://example.com/new/', 'Book.mdx', 'Book.mdd'],
        ['https://example.com/old/New.mdx', 'https://example.com/old/', 'New.mdx', 'New.mdd'],
    ])('a listing MDX redirected to %s discovers the delivered dictionary’s own companions', async (responseUrl, directory, name, resource) => {
        vi.stubGlobal('DOMParser', DOMParser);
        vi.stubGlobal('XMLHttpRequest', DownloadRequest);
        const controller = createController();
        const fetch = vi.fn(async () => new Response(`<a href="${name}">book</a><a href="${resource}">media</a>`, {headers: {'Content-Type': 'text/html'}}));
        vi.stubGlobal('fetch', fetch);
        const download = vi.spyOn(controller, '_downloadListingFiles').mockResolvedValue([new File(['media'], resource)]);
        const progress = vi.fn();
        const signal = new AbortController().signal;
        const task = controller._downloadMdxImportSourceFromListing({
            mdxLink: {url: 'https://example.com/old/Book.mdx', fileName: 'Book.mdx'},
            mddLinks: [{url: 'https://example.com/old/Book.mdd', fileName: 'Book.mdd'}],
        }, 120_000, progress, signal);
        const request = DownloadRequest.instances[0];
        Reflect.set(request, 'responseURL', responseUrl);
        request.onload?.();
        const source = await task;
        if (source.type !== 'mdx') { throw new Error('Expected MDX source'); }
        expect(source.mdxFile.name).toBe(name);
        expect(fetch).toHaveBeenCalledExactlyOnceWith(directory, {signal});
        expect(download).toHaveBeenCalledExactlyOnceWith([{url: directory + resource, fileName: resource}], 120_000, progress, signal);
        expect(DownloadRequest.instances).toHaveLength(1);
    });

    test.each([
        ['https://cdn.example.org/sets/Book%202.MDX', 'https://cdn.example.org/sets/', 'Book 2.MDX', 'Book 2.mdd'],
        ['https://cdn.example.org/opaque/download.bin', 'https://example.com/old/', 'Book.mdx', 'Book.mdd'],
    ])('direct MDX companion discovery follows a named redirect and preserves a generic download name (%s)', async (responseUrl, directory, mdxName, mddName) => {
        vi.stubGlobal('DOMParser', DOMParser);
        vi.stubGlobal('XMLHttpRequest', DownloadRequest);
        const listing = new Response(`<a href="${encodeURIComponent(mdxName)}">definitions</a><a href="${encodeURIComponent(mddName)}">media</a>`, {headers: {'Content-Type': 'text/html'}});
        const fetch = vi.fn().mockResolvedValue(listing);
        vi.stubGlobal('fetch', fetch);
        const controller = createController();
        const resource = new File(['media'], mddName);
        const download = vi.spyOn(controller, '_downloadListingFiles').mockResolvedValue([resource]);
        const signal = new AbortController().signal;
        const progress = vi.fn();
        const task = controller._createImportSourceFromUrl('https://example.com/old/Book.mdx', 120_000, progress, signal);
        const request = DownloadRequest.instances[0];
        Reflect.set(request, 'responseURL', responseUrl);
        request.onload?.();
        const source = await task;
        if (source.type !== 'mdx') { throw new Error('Expected MDX source'); }
        expect(source.mdxFile.name).toBe(mdxName);
        expect(new Uint8Array(await source.mdxFile.arrayBuffer())).toEqual(Uint8Array.of(0, 128, 255));
        expect(source.mddFiles).toEqual([resource]);
        expect(fetch).toHaveBeenCalledExactlyOnceWith(directory, {signal});
        expect(download).toHaveBeenCalledExactlyOnceWith([{url: directory + encodeURIComponent(mddName), fileName: mddName}], 120_000, progress, signal);
        expect(DownloadRequest.instances).toHaveLength(1);
    });

    test.each(['%2F', '%5C'])('an opaque MDX filename with %s cannot borrow resources from a different path', async (separator) => {
        vi.stubGlobal('DOMParser', DOMParser);
        const fetch = vi.fn().mockResolvedValue(new Response('<a href="Book.mdx">other</a><a href="Book.mdd">wrong media</a>', {headers: {'Content-Type': 'text/html'}}));
        vi.stubGlobal('fetch', fetch);
        const controller = createController();
        const download = vi.spyOn(controller, '_downloadDictionaryFileViaXhr').mockResolvedValue(new File(['entries'], 'generic'));
        const name = `nested${separator}Book.mdx`;
        const source = await controller._createImportSourceFromUrl(`https://example.com/${name}`, 120_000, vi.fn(), new AbortController().signal);
        if (source.type !== 'mdx') { throw new Error('Expected MDX source'); }
        expect(source.mdxFile.name).toBe(name);
        expect(source.mddFiles).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
        expect(download).toHaveBeenCalledOnce();
    });

    test('listing link resolution respects the HTML base while checking siblings against the delivered directory', () => {
        vi.stubGlobal('DOMParser', DOMParser);
        const controller = createController();
        const listing = controller._parseMdxListingDocument('https://example.com/sets/', [
            '<base href="../other/"><a href="Book.mdd">foreign</a>',
            '<a href="/sets/Book.mdx">dictionary</a><a href="../sets/Book.2.mdd">local</a>',
        ].join(''), null);
        expect(listing?.mddLinks).toEqual([{url: 'https://example.com/sets/Book.2.mdd', fileName: 'Book.2.mdd'}]);
    });

    test('decodes a filename independently of a literal percent in its directory or in its stem', () => {
        vi.stubGlobal('DOMParser', DOMParser);
        const listing = createController()._parseMdxListingDocument('https://example.com/100%/', '<a href="50%%20Book.mdx">definitions</a><a href="50%25%20Book.mdd">media</a>', null);
        expect(listing?.mdxLink.fileName).toBe('50% Book.mdx');
        expect(listing?.mddLinks.map(({fileName}) => fileName)).toEqual(['50% Book.mdd']);
    });

    test.each([
        ['https://example.com/dictionaries', 'https://example.com/dictionaries/'],
        ['https://example.com/dictionaries/', 'https://cdn.example.com/releases/current/'],
        ['https://example.com/dictionaries/', ''],
    ])('directory import resolves relative links against the delivered URL (%s -> %s)', async (url, responseUrl) => {
        vi.stubGlobal('DOMParser', DOMParser);
        const response = new Response('<a href="Book.mdx">MDX</a><a href="Book.10.mdd">volume 10</a><a href="Book.mdd">base</a><a href="Book.2.mdd">volume 2</a><a href="../Other.mdd">other directory</a>', {headers: {'Content-Type': 'text/html'}});
        Object.defineProperty(response, 'url', {value: responseUrl});
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
        const controller = createController();
        const source = {type: 'mdx', mdxFile: new File(['fixture'], 'Book.mdx'), mddFiles: []};
        const download = vi.fn().mockResolvedValue(source);
        Reflect.set(controller, '_downloadMdxImportSourceFromListing', download);
        const signal = new AbortController().signal;
        const onProgress = vi.fn();
        await expect(Reflect.get(controller, '_createImportSourceFromUrl').call(controller, url, 120_000, onProgress, signal)).resolves.toBe(source);
        const base = responseUrl || url;
        expect(download).toHaveBeenCalledExactlyOnceWith({
            mdxLink: {url: new URL('Book.mdx', base).href, fileName: 'Book.mdx'},
            mddLinks: ['Book.mdd', 'Book.2.mdd', 'Book.10.mdd'].map((fileName) => ({url: new URL(fileName, base).href, fileName})),
        }, 120_000, onProgress, signal);
    });

    test('a generic download redirected to an MDX uses its final name and companions without downloading it twice', async () => {
        vi.stubGlobal('DOMParser', DOMParser);
        const response = new Response('definitions', {headers: {'Content-Type': 'application/octet-stream'}});
        Object.defineProperty(response, 'url', {value: 'https://example.com/files/Book%202.MDX?version=1'});
        const listing = new Response('<a href="Book%202.MDX">book</a><a href="Book%202.mdd">media</a>', {headers: {'Content-Type': 'text/html'}});
        const fetch = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(listing);
        vi.stubGlobal('fetch', fetch);
        const controller = createController();
        const resource = new File(['media'], 'Book 2.mdd');
        const download = vi.fn().mockResolvedValue(resource);
        controller._downloadDictionaryFileViaXhr = download;
        const signal = new AbortController().signal;
        const onProgress = vi.fn();
        const source = await controller._createImportSourceFromUrl('https://example.com/download', 120_000, onProgress, signal);
        expect(source.type).toBe('mdx');
        if (source.type !== 'mdx') { throw new Error('Expected MDX source'); }
        expect(source.mdxFile.name).toBe('Book 2.MDX');
        expect(await source.mdxFile.text()).toBe('definitions');
        expect(source.mddFiles).toEqual([resource]);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenLastCalledWith('https://example.com/files/', {signal});
        const resourceUrl = 'https://example.com/files/Book%202.mdd';
        expect(download).toHaveBeenCalledExactlyOnceWith(resourceUrl, 120_000, onProgress, signal, {responseUrl: resourceUrl});
    });

    test('redirected optional listing retains matching media and excludes other directories', async () => {
        vi.stubGlobal('DOMParser', DOMParser);
        const response = new Response('<a href="Book.mdx">MDX</a><a href="Book.mdd">base</a><a href="../Book.1.mdd">other directory</a>', {headers: {'Content-Type': 'text/html'}});
        Object.defineProperty(response, 'url', {value: 'https://example.com/releases/current/'});
        const fetch = vi.fn().mockResolvedValue(response);
        vi.stubGlobal('fetch', fetch);
        const controller = createController();
        const signal = new AbortController().signal;
        await expect(Reflect.get(controller, '_getMdxListingForUrl').call(controller, 'https://example.com/releases/Book.mdx', 'Book.mdx', signal)).resolves.toEqual({
            mdxLink: {url: 'https://example.com/releases/current/Book.mdx', fileName: 'Book.mdx'},
            mddLinks: [{url: 'https://example.com/releases/current/Book.mdd', fileName: 'Book.mdd'}],
        });
        expect(fetch).toHaveBeenCalledExactlyOnceWith('https://example.com/releases/', {signal});
    });
});

describe('standalone MDD URL imports', () => {
    test('rejects a resource link before downloading it as a ZIP', async () => {
        const fetch = vi.fn().mockResolvedValue(new Response('media'));
        vi.stubGlobal('fetch', fetch);
        await expect(createController()._createImportSourceFromUrl('https://example.com/Book.2%2EMDD?version=1', 120_000, vi.fn(), new AbortController().signal)).rejects.toThrow(/MDD.*MDX/u);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('a generic URL redirected to an MDD cancels the unused body', async () => {
        const response = new Response('media');
        Object.defineProperty(response, 'url', {value: 'https://example.com/Book.mdd'});
        const cancel = vi.spyOn(/** @type {ReadableStream} */ (response.body), 'cancel');
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
        await expect(createController()._createImportSourceFromUrl('https://example.com/download', 120_000, vi.fn(), new AbortController().signal)).rejects.toThrow(/MDD.*MDX/u);
        expect(cancel).toHaveBeenCalledOnce();
    });
});

test.each(['Book.zip', 'Book.mdx'])('a %s link redirected to a standalone MDD is rejected', async (name) => {
    vi.stubGlobal('XMLHttpRequest', DownloadRequest);
    const task = createController()._createImportSourceFromUrl(`https://example.com/${name}`, 120_000, vi.fn(), new AbortController().signal);
    const request = DownloadRequest.instances[0];
    Reflect.set(request, 'responseURL', 'https://example.com/Book.MDD');
    request.onload?.();
    await expect(task).rejects.toThrow(/MDD.*MDX/u);
});

test('leaving Settings cancels a pending URL download and releases its listener', async () => {
    vi.stubGlobal('XMLHttpRequest', DownloadRequest);
    const batch = new AbortController();
    const remove = vi.spyOn(batch.signal, 'removeEventListener');
    const files = createController()._generateFilesFromUrls(['https://example.com/Book.mdx'], vi.fn(), batch.signal);
    const task = files.next();
    batch.abort(new Error('Leaving Settings'));
    await expect(task).rejects.toThrow('Leaving Settings');
    expect(DownloadRequest.instances[0].abort).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
});

describe('dictionary download identity', () => {
    test('only HTTP request identity decides duplicates and failed downloads retain their original spelling', () => {
        const first = 'https://Example.com:443/%23Book.mdx?v=1#top';
        const second = 'https://example.com/%23Book.mdx?v=2';
        const urls = [first, 'https://example.com/%23Book.mdx?v=1#download', second, second + '#', 'manabitan-e2e-dict:a#1', 'manabitan-e2e-dict:a#2', 'invalid input'];
        expect(createController()._normalizeImportUrls(urls.join('\n'))).toEqual([first, second, ...urls.slice(4)]);
    });

    /**
     * @param {string} name
     * @returns {Promise<File[]>}
     */
    function downloadVolume(name) {
        vi.stubGlobal('XMLHttpRequest', DownloadRequest);
        const resource = {url: 'https://example.com/Book.1.mdd', fileName: 'Book.1.mdd'};
        const task = createController()._downloadListingFiles([resource], 120_000, vi.fn(), new AbortController().signal);
        const request = DownloadRequest.instances[0];
        Reflect.set(request, 'responseURL', 'https://cdn.example.com/' + name + '?token=private');
        request.onload?.();
        return task;
    }

    test.each(['Other.1.mdd', 'Book.2.MDD', 'Book.mdd', 'Book.1%2Emdx', 'Book.zip'])('a companion redirected to %s cannot be relabelled as the first volume', async (name) => {
        const task = downloadVolume(name);
        await expect(task).rejects.toThrow(/Book\.1\.mdd.*redirect/iu);
        await expect(task).rejects.not.toThrow(/private/u);
        expect(DownloadRequest.instances[0].onload).toBeNull();
    });

    test.each(['BOOK%2E1.MDD', 'opaque/download.bin', 'download'])('a compatible companion redirect to %s keeps its listed name and bytes', async (name) => {
        const [file] = await downloadVolume(name);
        expect(file.name).toBe('Book.1.mdd');
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(Uint8Array.of(0, 128, 255));
    });
});
