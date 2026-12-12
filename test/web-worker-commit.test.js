/* SPDX-License-Identifier: GPL-3.0-or-later */
import {afterEach, expect, test, vi} from 'vitest';

const controls = vi.hoisted(() => ({
    counts: vi.fn(async () => ({})),
    imported: vi.fn(async () => ({result: {title: 'Fixture'}, errors: []})),
}));

vi.mock('../ext/js/dictionary/dictionary-database.js', () => ({
    DictionaryDatabase: class {
        prepare = vi.fn();
        usesFallbackStorage = () => false;
        getDictionaryInfo = async () => (controls.imported.mock.calls.length > 0 ? [{title: 'Fixture'}] : []);
        getDictionaryCounts = controls.counts;
    },
}));
vi.mock('../ext/js/dictionary/dictionary-importer.js', () => ({
    DictionaryImporter: class {
        importDictionary = controls.imported;
    },
}));
vi.mock('../ext/js/dictionary/dictionary-importer-media-loader.js', () => ({DictionaryImporterMediaLoader: class {}}));
vi.mock('../ext/js/language/translator.js', () => ({
    Translator: class {
        prepare = vi.fn();
        clearDatabaseCaches = vi.fn();
    },
}));

afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.resetModules();
});

/**
 * @param {string} contents
 * @returns {Promise<{host: EventTarget, replies: import('../ext/web/protocol.js').Reply[]}>}
 */
async function startWorker(contents) {
    /** @type {import('../ext/web/protocol.js').Reply[]} */
    const replies = [];
    const host = Object.assign(new EventTarget(), {postMessage: (/** @type {import('../ext/web/protocol.js').Reply} */ reply) => replies.push(reply)});
    const directory = {getFileHandle: async () => ({getFile: async () => new Blob([contents])})};
    vi.stubGlobal('self', host);
    vi.stubGlobal('navigator', {
        locks: {request: vi.fn((_name, _options, run) => run())},
        storage: {getDirectory: async () => ({getDirectoryHandle: async () => directory})},
    });
    await import('../ext/web/worker.js');
    host.dispatchEvent(new MessageEvent('message', {data: {version: 1, id: 1, operation: 'open', parameters: {}}}));
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    return {host, replies};
}

test('a first write interrupted before close leaves an empty file and no committed settings', async () => {
    const {replies} = await startWorker('');
    expect(replies[0].result).toMatchObject({preferences: {disabled: [], defaultChoice: 'unasked', defaultTitle: null}});
});

test('nonempty malformed settings still block startup', async () => {
    const {replies} = await startWorker('{"version":');
    expect(replies[0].error?.name).toBe('SyntaxError');
});

test('cancellation while gathering status preserves the commit and reports the cancellation', async () => {
    const {host, replies} = await startWorker('{"version":1,"disabled":[],"defaultChoice":"unasked","defaultTitle":null}');
    expect(replies[0].error).toBeUndefined();
    /** @type {PromiseWithResolvers<object>} */
    const counts = Promise.withResolvers();
    controls.counts.mockImplementationOnce(() => counts.promise);
    host.dispatchEvent(new MessageEvent('message', {data: {version: 1, id: 2, operation: 'import', parameters: {archive: new Blob(['fixture'])}}}));
    await vi.waitFor(() => expect(controls.counts).toHaveBeenCalledTimes(2));
    host.dispatchEvent(new MessageEvent('message', {data: {version: 1, id: 2, operation: 'cancel'}}));
    counts.resolve({});
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[1].result).toMatchObject({
        summary: {title: 'Fixture'},
        cancelledAfterCommit: true,
        status: {dictionaries: [{title: 'Fixture'}]},
    });
});
