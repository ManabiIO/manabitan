/* SPDX-License-Identifier: GPL-3.0-or-later */
import {expect, test, vi} from 'vitest';
import {ReaderMedia} from '../ext/web/render.js';

/**
 * @returns {{media: import('../ext/web/client.js').ManabiTanWebClient, resolvers: Array<() => void>, requests: import('vitest').Mock}}
 */
function controlledMedia() {
    /** @type {Array<() => void>} */
    const resolvers = [];
    const requests = vi.fn(() => new Promise((resolve) => {
        resolvers.push(() => resolve({content: new ArrayBuffer(1), mediaType: 'image/png'}));
    }));
    const media = /** @type {import('../ext/web/client.js').ManabiTanWebClient} */ (/** @type {unknown} */ (Object.assign(new EventTarget(), {media: requests})));
    return {media, resolvers, requests};
}

test('Reader creates image URLs for APNG, BMP and ICO while refusing empty and non-image responses', async () => {
    const requests = vi.fn((_dictionary, path) => Promise.resolve({
        content: new ArrayBuffer(path === 'empty' ? 0 : 1),
        mediaType: path === 'empty' ? 'image/png' : path,
    }));
    const client = /** @type {import('../ext/web/client.js').ManabiTanWebClient} */ (/** @type {unknown} */ (Object.assign(new EventTarget(), {media: requests})));
    const manager = new ReaderMedia(client, () => {});
    const created = vi.spyOn(URL, 'createObjectURL');
    try {
        const types = ['image/apng', 'image/bmp', 'image/x-icon'];
        for (const type of [...types, 'empty', 'text/html']) {
            const loaded = await new Promise((resolve) => {
                manager.loadMediaUrl(type, 'A', () => resolve(true), () => resolve(false));
            });
            expect(loaded, type).toBe(types.includes(type));
        }
        expect(created.mock.calls.map(([blob]) => blob instanceof Blob && blob.type)).toEqual(types);
    } finally {
        manager.dispose();
        created.mockRestore();
    }
});

test('one render bounds concurrent media requests and preserves duplicate coalescing', async () => {
    const {media, resolvers, requests} = controlledMedia();
    const manager = new ReaderMedia(media, () => {});
    let loaded = 0;
    let failed = 0;
    const loadedCallback = () => { loaded++; };
    const failedCallback = () => { failed++; };
    try {
        for (let i = 0; i < 9; ++i) {
            manager.loadMediaUrl(`media-${i}.png`, 'A', loadedCallback, failedCallback);
        }
        manager.loadMediaUrl('media-0.png', 'A', loadedCallback, failedCallback);
        await vi.waitFor(() => { expect(requests).toHaveBeenCalledTimes(4); });
        for (let i = 0; i < 9; ++i) {
            await vi.waitFor(() => { expect(resolvers.length).toBeGreaterThan(i); });
            resolvers[i]();
        }
        await vi.waitFor(() => { expect(loaded).toBe(10); });
        expect(requests).toHaveBeenCalledTimes(9);
        expect(failed).toBe(0);
    } finally {
        manager.dispose();
    }
});

test('deletion blocks queued and in-flight images only for the affected dictionary', async () => {
    const {media, resolvers, requests} = controlledMedia();
    const manager = new ReaderMedia(media, () => {});
    const loaded = vi.fn();
    const failed = vi.fn();
    try {
        for (const name of ['A', 'B', 'C', 'D']) {
            manager.loadMediaUrl('same.png', name, loaded, failed);
        }
        manager.loadMediaUrl('same.png', 'A', loaded, failed);
        manager.loadMediaUrl('queued.png', 'A', loaded, failed);
        await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(4));
        media.dispatchEvent(new CustomEvent('dictionaryinvalidate', {detail: {deletionTitle: 'A'}}));
        for (const resolve of resolvers) { resolve(); }
        await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(3));
        expect(loaded).toHaveBeenCalledTimes(3);
        expect(requests).toHaveBeenCalledTimes(4);
    } finally {
        manager.dispose();
    }
});

test('media queue refuses excess unique URLs and does not start requests after disposal', async () => {
    const {media, resolvers, requests} = controlledMedia();
    const manager = new ReaderMedia(media, () => {});
    const failed = vi.fn();
    for (let i = 0; i < 128; ++i) {
        manager.loadMediaUrl(`media-${i}.png`, 'A', () => {}, failed);
    }
    manager.loadMediaUrl('overflow.png', 'A', () => {}, failed);
    await vi.waitFor(() => { expect(failed).toHaveBeenCalledTimes(1); });
    expect(requests).toHaveBeenCalledTimes(4);
    manager.dispose();
    for (const resolve of resolvers) { resolve(); }
    await Promise.resolve();
    await Promise.resolve();
    expect(requests).toHaveBeenCalledTimes(4);
});

test('rendered media have a cumulative blob budget, with coalescing and cleanup', async () => {
    const mebibyte = 1024 * 1024;
    const sizes = new Map([
        ['large-a.png', 30 * mebibyte],
        ['large-b.png', 30 * mebibyte],
        ['small.png', 2 * mebibyte],
        ['excess.png', 10 * mebibyte],
    ]);
    const requests = vi.fn((_dictionary, path) => Promise.resolve({
        content: {byteLength: sizes.get(path)},
        mediaType: 'image/png',
    }));
    const media = /** @type {import('../ext/web/client.js').ManabiTanWebClient} */ (/** @type {unknown} */ (Object.assign(new EventTarget(), {media: requests})));
    // Simulate large media sizes without allocating hundreds of MiB in CI.
    vi.stubGlobal('Blob', class {
        /**
         * @param {Array<{byteLength: number}>} parts
         */
        constructor(parts) { this.size = parts[0].byteLength; }
    });
    let objectUrlId = 0;
    const created = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:fixture-${++objectUrlId}`);
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const manager = new ReaderMedia(media, () => {});
    const loaded = vi.fn();
    const failed = vi.fn();
    try {
        for (const name of sizes.keys()) {
            manager.loadMediaUrl(name, 'Test', loaded, failed);
        }
        manager.loadMediaUrl('large-a.png', 'Test', loaded, failed);
        await vi.waitFor(() => { expect(loaded).toHaveBeenCalledTimes(4); });
        await vi.waitFor(() => { expect(failed).toHaveBeenCalledTimes(1); });
        expect(requests).toHaveBeenCalledTimes(4);
        expect(created).toHaveBeenCalledTimes(3);
    } finally {
        manager.dispose();
        expect(revoked).toHaveBeenCalledTimes(3);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});

test('transient media errors do not poison the URL cache or duplicate a recovered blob', async () => {
    const requests = vi.fn()
        .mockRejectedValueOnce(new Error('busy'))
        .mockResolvedValue({content: new ArrayBuffer(1), mediaType: 'image/png'});
    const client = /** @type {import('../ext/web/client.js').ManabiTanWebClient} */ (/** @type {unknown} */ (Object.assign(new EventTarget(), {media: requests})));
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:media-retry');
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const manager = new ReaderMedia(client, () => {});
    const loaded = vi.fn();
    const failed = vi.fn();
    try {
        manager.loadMediaUrl('retry.png', 'Test', loaded, failed);
        await vi.waitFor(() => { expect(failed).toHaveBeenCalledTimes(1); });
        manager.loadMediaUrl('retry.png', 'Test', loaded, failed);
        manager.loadMediaUrl('retry.png', 'Test', loaded, failed);
        await vi.waitFor(() => { expect(loaded).toHaveBeenCalledTimes(2); });
        expect(requests).toHaveBeenCalledTimes(2);
        expect(created).toHaveBeenCalledTimes(1);
        expect(failed).toHaveBeenCalledTimes(1);
    } finally {
        manager.dispose();
        expect(revoked).toHaveBeenCalledTimes(1);
        vi.restoreAllMocks();
    }
});

test('repeated failed image retries cannot bypass the render request cap', async () => {
    const requests = vi.fn().mockRejectedValue(new Error('worker busy'));
    const client = /** @type {import('../ext/web/client.js').ManabiTanWebClient} */ (/** @type {unknown} */ (Object.assign(new EventTarget(), {media: requests})));
    const manager = new ReaderMedia(client, () => {});
    const failed = vi.fn();
    try {
        for (let i = 0; i < 129; ++i) {
            await new Promise((resolve) => {
                manager.loadMediaUrl('retry.png', 'Test', () => resolve(null), () => {
                    failed();
                    resolve(null);
                });
            });
        }
        expect(requests).toHaveBeenCalledTimes(128);
        expect(failed).toHaveBeenCalledTimes(129);
    } finally {
        manager.dispose();
    }
});
