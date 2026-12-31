/* Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later */
import {describe, expect, vi} from 'vitest';
import {DictionaryImportTimeoutError} from '../ext/js/pages/settings/dictionary-controller.js';
import {createDomTest} from './fixtures/dom-test.js';
import {createDictionarySettingsHarness, dictionaryRow} from './fixtures/dictionary-settings-harness.js';

const domTest = createDomTest();

/**
 * @param {string} title
 * @returns {{ok: boolean, status: number, json: () => Promise<{title: string, revision: string, format: number, downloadUrl: string}>, body: {cancel: ReturnType<typeof vi.fn>}}}
 */
function indexResponse(title) {
    return {
        ok: true,
        status: 200,
        json: async () => ({title, revision: '2', format: 3, downloadUrl: `https://example.test/${title}.zip`}),
        body: {cancel: vi.fn().mockResolvedValue(void 0)},
    };
}

/**
 * @param {import('jsdom').DOMWindow} window
 * @returns {Promise<{harness: Awaited<ReturnType<typeof createDictionarySettingsHarness>>, dictionary: import('../ext/js/pages/settings/dictionary-controller.js').DictionaryController, entries: import('../ext/js/pages/settings/dictionary-controller.js').DictionaryController['_dictionaryEntries'], checkButton: HTMLButtonElement, mutationButton: HTMLButtonElement, mutationButtons: HTMLButtonElement[]}>}
 */
async function setup(window) {
    const harness = await createDictionarySettingsHarness(window, [dictionaryRow('A'), dictionaryRow('B')]);
    const {dictionary} = harness;
    for (const entry of dictionary._dictionaryEntries) {
        Object.assign(entry._dictionaryInfo, {
            isUpdatable: true,
            indexUrl: `https://example.test/${entry.dictionaryTitle}/index.json`,
            downloadUrl: `https://example.test/${entry.dictionaryTitle}/old.zip`,
            revision: '1',
        });
    }
    const checkButton = /** @type {HTMLButtonElement} */ (window.document.querySelector('#dictionary-check-updates'));
    Reflect.set(dictionary, '_checkUpdatesButton', checkButton);
    Reflect.set(dictionary, '_checkingIntegrity', false);
    Reflect.set(dictionary, '_checkingUpdates', false);
    Reflect.set(dictionary, '_isTaskQueueRunning', false);
    const mutationButton = /** @type {HTMLButtonElement} */ (window.document.querySelector('#dictionary-check-integrity'));
    const mutationButtons = [...window.document.querySelectorAll('.dictionary-database-mutating-input')].map((button) => /** @type {HTMLButtonElement} */ (button));
    return {harness, dictionary, entries: dictionary._dictionaryEntries, checkButton, mutationButton, mutationButtons};
}

describe('dictionary provider update check deadline', () => {
    domTest('bounds a stalled headers request, keeps a successful sibling, ignores late data, and permits retry', async ({window}) => {
        vi.useFakeTimers();
        const {harness, dictionary, entries, checkButton, mutationButton, mutationButtons} = await setup(window);
        /** @type {AbortSignal|undefined} */
        let firstSignal;
        /** @type {(response: Response) => void} */
        let resolveLateHeaders = () => {};
        const lateResponse = indexResponse('A');
        let finished = false;
        try {
            vi.stubGlobal('fetch', vi.fn((url, init) => {
                if (url === 'https://example.test/A/index.json') {
                    firstSignal = init?.signal;
                    return new Promise((resolve) => { resolveLateHeaders = resolve; });
                }
                return Promise.resolve(indexResponse('B'));
            }));
            const running = dictionary._checkForUpdates().then(() => { finished = true; });
            await vi.waitFor(() => expect(entries[1]._updatesAvailable.hidden).toBe(false));
            expect(mutationButton.disabled).toBe(true);
            expect(mutationButtons.every((button) => button.disabled)).toBe(true);

            await vi.advanceTimersByTimeAsync(60_000);
            await Promise.resolve();
            const finishedAtDeadline = finished;
            if (!finishedAtDeadline) { resolveLateHeaders(/** @type {Response} */ (/** @type {unknown} */ (lateResponse))); }
            await running;
            resolveLateHeaders(/** @type {Response} */ (/** @type {unknown} */ (lateResponse)));
            await Promise.resolve();
            await Promise.resolve();

            expect(finishedAtDeadline).toBe(true);
            expect(firstSignal?.aborted).toBe(true);
            expect(entries[0]._updatesAvailable.hidden).toBe(true);
            expect(entries[0].updateDownloadUrl).toBeNull();
            expect(lateResponse.body.cancel).toHaveBeenCalledOnce();
            expect(entries[1]._updatesAvailable.hidden).toBe(false);
            expect(mutationButton.disabled).toBe(false);
            expect(mutationButtons.every((button) => !button.disabled)).toBe(true);
            expect(dictionary._checkingUpdates).toBe(false);
            expect(checkButton.disabled).toBe(false);

            vi.stubGlobal('fetch', vi.fn((url) => Promise.resolve(indexResponse(url.includes('/A/') ? 'A' : 'B'))));
            await dictionary._checkForUpdates();
            expect(entries[0]._updatesAvailable.hidden).toBe(false);
            expect(checkButton.textContent).toBe('2 updates');
        } finally {
            vi.useRealTimers();
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('bounds a stalled response body, cancels it, and suppresses its late parsed index', async ({window}) => {
        vi.useFakeTimers();
        const {harness, dictionary, entries, mutationButton, mutationButtons} = await setup(window);
        /** @type {AbortSignal|undefined} */
        let bodySignal;
        /** @type {(value: unknown) => void} */
        let resolveLateBody = () => {};
        const cancelBody = vi.fn().mockResolvedValue(void 0);
        let finished = false;
        try {
            vi.stubGlobal('fetch', vi.fn((url, init) => {
                if (url === 'https://example.test/A/index.json') {
                    bodySignal = init?.signal;
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        json: () => new Promise((resolve) => { resolveLateBody = resolve; }),
                        body: {cancel: cancelBody},
                    });
                }
                return Promise.resolve(indexResponse('B'));
            }));
            const running = dictionary._checkForUpdates().then(() => { finished = true; });
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            expect(entries[1]._updatesAvailable.hidden).toBe(false);

            await vi.advanceTimersByTimeAsync(60_000);
            await Promise.resolve();
            const finishedAtDeadline = finished;
            if (!finishedAtDeadline) { resolveLateBody({title: 'A', revision: '2', format: 3}); }
            await running;
            resolveLateBody({title: 'A', revision: '2', format: 3});
            await Promise.resolve();
            await Promise.resolve();

            expect(finishedAtDeadline).toBe(true);
            expect(bodySignal?.aborted).toBe(true);
            expect(cancelBody).toHaveBeenCalledOnce();
            expect(entries[0]._updatesAvailable.hidden).toBe(true);
            expect(entries[0].updateDownloadUrl).toBeNull();
            expect(mutationButton.disabled).toBe(false);
            expect(mutationButtons.every((button) => !button.disabled)).toBe(true);
        } finally {
            vi.useRealTimers();
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('entry cleanup invalidates pending headers and body responses', async ({window}) => {
        vi.useFakeTimers();
        const {harness, entries} = await setup(window);
        const headerEntry = entries[0];
        /** @type {AbortSignal|undefined} */
        let headersSignal;
        /** @type {(response: Response) => void} */
        let resolveHeaders = () => {};
        /** @type {AbortSignal|undefined} */
        let bodySignal;
        /** @type {(value: unknown) => void} */
        let resolveBody = () => {};
        const lateHeadersResponse = indexResponse('A');
        try {
            vi.stubGlobal('fetch', vi.fn((url, init) => {
                if (url === 'https://example.test/A/index.json') {
                    headersSignal = init?.signal;
                    return new Promise((resolve) => { resolveHeaders = resolve; });
                }
                return Promise.resolve(indexResponse('B'));
            }));
            const headersCheck = headerEntry.checkForUpdate();
            headerEntry.cleanup();
            resolveHeaders(/** @type {Response} */ (/** @type {unknown} */ (lateHeadersResponse)));
            await expect(headersCheck).rejects.toThrow('cancelled');
            expect(headersSignal?.aborted).toBe(true);
            expect(lateHeadersResponse.body.cancel).toHaveBeenCalledOnce();
            expect(headerEntry._updatesAvailable.hidden).toBe(true);
            expect(headerEntry.updateDownloadUrl).toBeNull();

            const bodyEntry = entries[1];
            const cancelBody = vi.fn().mockResolvedValue(void 0);
            vi.stubGlobal('fetch', vi.fn((_url, init) => {
                bodySignal = init?.signal;
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: () => new Promise((resolve) => { resolveBody = resolve; }),
                    body: {cancel: cancelBody},
                });
            }));
            const bodyCheck = bodyEntry.checkForUpdate();
            await Promise.resolve();
            await Promise.resolve();
            bodyEntry.cleanup();
            resolveBody({title: 'B', revision: '2', format: 3, downloadUrl: 'https://example.test/B-new.zip'});
            await expect(bodyCheck).rejects.toThrow('cancelled');
            expect(bodySignal?.aborted).toBe(true);
            expect(bodyEntry._updatesAvailable.hidden).toBe(true);
            expect(bodyEntry.updateDownloadUrl).toBeNull();
        } finally {
            vi.useRealTimers();
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('integrity details show both missing and unexpected records even when one count is zero', async ({window}) => {
        const {harness, entries} = await setup(window);
        try {
            const details = window.document.createElement('div');
            entries[0].setCounts({terms: 0, kanji: 2, termMeta: 0, kanjiMeta: 0});
            entries[0]._setupDetails(details);
            await Promise.resolve();
            expect(details.querySelector('[data-type="terms"] .dictionary-details-entry-info')?.textContent).toBe('Expected: 1 (Database: 0)');
            expect(details.querySelector('[data-type="kanji"] .dictionary-details-entry-info')?.textContent).toBe('Expected: 0 (Database: 2)');
            expect(details.querySelector('[data-type="termMeta"]')).toBeNull();
        } finally {
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('rebuilding rows releases blocked requests and queued mutations immediately', async ({window}) => {
        vi.useFakeTimers();
        const {harness, dictionary, mutationButton} = await setup(window);
        try {
            const body = vi.fn(() => new Promise(() => {}));
            const cancel = vi.fn().mockResolvedValue(void 0);
            vi.stubGlobal('fetch', vi.fn((url) => (url.includes('/A/') ?
                new Promise(() => {}) :
                Promise.resolve({ok: true, json: body, body: {cancel}}))));
            const options = await dictionary._settingsController.getOptions();
            const update = vi.spyOn(dictionary, '_updateDictionary').mockResolvedValue(void 0);
            const running = dictionary._checkForUpdates();
            dictionary._enqueueTask({type: 'update', dictionaryTitle: 'A', downloadUrl: 'https://example.test/A.zip'});
            await Promise.resolve();
            expect(body).toHaveBeenCalledOnce();
            expect(update).not.toHaveBeenCalled();
            dictionary._updateCurrentEntries(options);
            await vi.advanceTimersByTimeAsync(0);
            expect(dictionary._checkingUpdates).toBe(false);
            expect(cancel).toHaveBeenCalledOnce();
            expect(mutationButton.disabled).toBe(false);
            expect(update).toHaveBeenCalledOnce();
            await running;
        } finally {
            vi.useRealTimers();
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('checks each title once, updates every alias, and permits retry after no updates', async ({window}) => {
        const {harness, dictionary, checkButton} = await setup(window);
        try {
            const options = await dictionary._settingsController.getOptions();
            options.dictionaries.push({...options.dictionaries[0], alias: 'Second A'});
            dictionary._updateCurrentEntries(options);
            const fetchIndex = vi.fn((url) => Promise.resolve(indexResponse(url.includes('/A/') ? 'A' : 'B')));
            vi.stubGlobal('fetch', fetchIndex);
            await dictionary._checkForUpdates();
            expect(fetchIndex).toHaveBeenCalledTimes(2);
            expect(checkButton.textContent).toBe('2 updates');
            const rows = dictionary._dictionaryEntries;
            expect(rows.map((row) => row.updateDownloadUrl)).toEqual(['https://example.test/A.zip', 'https://example.test/B.zip', 'https://example.test/A.zip']);
            for (const row of rows) { row._dictionaryInfo.revision = '2'; }
            await dictionary._checkForUpdates();
            expect(checkButton.textContent).toBe('No updates');
            expect(checkButton.disabled).toBe(false);
            expect(rows.every((row) => row.updateDownloadUrl === null && row._updatesAvailable.hidden)).toBe(true);
        } finally {
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('uses the advertised revision only for the checked installation and download', async ({window}) => {
        const {harness, dictionary, entries} = await setup(window);
        try {
            const info = entries[0]._dictionaryInfo;
            const downloadUrl = 'https://example.test/new.mdx';
            const response = indexResponse('A');
            response.json = async () => ({title: 'A', revision: '2', format: 3, downloadUrl});
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
            await dictionary._checkForUpdates();
            dictionary._updateCurrentEntries(await harness.settings.getOptions());
            expect(dictionary._getMdxUpdate(info, downloadUrl)).toEqual({revision: '2', indexUrl: info.indexUrl, downloadUrl});
            expect(dictionary._getMdxUpdate(info, [new File(['x'], 'new.mdx')])).toBeUndefined();
            expect(dictionary._getMdxUpdate({...info, storageGenerationId: 'replacement'}, downloadUrl)).toBeUndefined();
            expect(dictionary._getMdxUpdate(info, 'https://example.test/other.mdx')).toBeUndefined();
            const installed = {...info, downloadUrl: 'https://example.test/old.mdx'};
            expect(dictionary._getMdxUpdate(installed, installed.downloadUrl)).toEqual({revision: '1', indexUrl: info.indexUrl, downloadUrl: installed.downloadUrl});
            for (const indexUrl of ['https://example.test/moved.json', 'file:///untrusted.json']) {
                response.json = async () => ({title: 'A', revision: '3', format: 3, downloadUrl, indexUrl});
                await dictionary._checkForUpdates();
                expect(dictionary._getMdxUpdate(info, downloadUrl)?.indexUrl).toBe(indexUrl.startsWith('https:') ? indexUrl : info.indexUrl);
            }
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, {status: 404})));
            await dictionary._checkForUpdates();
            expect(dictionary._getMdxUpdate(info, downloadUrl)).toBeUndefined();
        } finally {
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('a confirmed update waiting on another provider preserves its failure after the queue drains', async ({window}) => {
        const {harness, dictionary, entries} = await setup(window);
        try {
            const slow = Promise.withResolvers();
            vi.stubGlobal('fetch', vi.fn(async (url) => (url.includes('/A/') ? slow.promise : indexResponse('B'))));
            const replace = vi.spyOn(harness.settings, 'importDictionaryFromUrl').mockResolvedValue({ok: true, errors: [], importedTitles: ['B']});
            vi.spyOn(dictionary, '_validateUpdatedDictionaryState').mockResolvedValue(void 0);
            const checking = dictionary._checkForUpdates();
            await vi.waitFor(() => expect(entries[1]._updatesAvailable.hidden).toBe(false));
            dictionary._enqueueTask({type: 'update', dictionaryTitle: 'B', downloadUrl: 'https://example.test/B.zip'});
            expect(replace).not.toHaveBeenCalled();
            slow.resolve(new Response(null, {status: 503}));
            await checking;
            await vi.waitFor(() => expect(dictionary._dictionaryTaskQueue).toHaveLength(0));
            expect(replace).toHaveBeenCalledOnce();
            const errors = window.document.querySelectorAll('#dictionary-error p');
            expect(errors).toHaveLength(1);
            expect(errors[0].textContent).toMatch(/^A.*503/u);
        } finally {
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('keeps timeout and recovery errors alongside other queued failures until an independent retry', async ({window}) => {
        const {harness, dictionary} = await setup(window);
        try {
            const timeout = new DictionaryImportTimeoutError('Import timed out.');
            vi.spyOn(harness.settings, 'importDictionaryFromUrl')
                .mockResolvedValueOnce({ok: false, errors: [timeout], importedTitles: []})
                .mockResolvedValueOnce({ok: false, errors: [new Error('Storage full')], errorMessages: ['Free up space.'], importedTitles: []})
                .mockResolvedValue({ok: true, errors: [], importedTitles: ['A']});
            vi.spyOn(dictionary, '_recoverTimedOutUpdateState').mockRejectedValue(new Error('Catalog unavailable.'));
            vi.spyOn(dictionary, '_validateUpdatedDictionaryState').mockResolvedValue(void 0);
            const retry = () => dictionary._enqueueTask({type: 'update', dictionaryTitle: 'A', downloadUrl: 'https://example.test/A.zip'});
            retry();
            dictionary._enqueueTask({type: 'update', dictionaryTitle: 'B', downloadUrl: 'https://example.test/B.zip'});
            await vi.waitFor(() => expect(dictionary._dictionaryTaskQueue).toHaveLength(0));
            const errors = /** @type {HTMLElement} */ (window.document.querySelector('#dictionary-error'));
            expect([...errors.children].map(({textContent}) => textContent)).toEqual([
                expect.stringMatching(/^A.*Import timed out.*Catalog unavailable/u), expect.stringMatching(/^B.*Free up space/u),
            ]);
            retry();
            await vi.waitFor(() => expect(dictionary._dictionaryTaskQueue).toHaveLength(0));
            expect(errors.hidden).toBe(true);
            expect(errors.childElementCount).toBe(0);
        } finally {
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('rejects unusable provider download URLs before advertising an update', async ({window}) => {
        const {harness, entries} = await setup(window);
        try {
            for (const downloadUrl of ['', './latest.zip', 'file:///book.zip']) {
                const response = indexResponse('A');
                response.json = async () => ({title: 'A', revision: '2', format: 3, downloadUrl});
                vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
                await expect(entries[0].checkForUpdate()).rejects.toThrow('download URL');
                expect(entries[0].updateDownloadUrl).toBeNull();
                expect(entries[0]._updatesAvailable.hidden).toBe(true);
            }
        } finally {
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('list rebuild suppresses stale aggregate update results', async ({window}) => {
        vi.useFakeTimers();
        const {harness, dictionary, entries, checkButton} = await setup(window);
        /** @type {(response: Response) => void} */
        let resolveHeaders = () => {};
        const staleResponse = indexResponse('A');
        try {
            vi.stubGlobal('fetch', vi.fn((url) => {
                if (url === 'https://example.test/A/index.json') {
                    return new Promise((resolve) => { resolveHeaders = resolve; });
                }
                return Promise.resolve(indexResponse('B'));
            }));
            const running = dictionary._checkForUpdates();
            const currentOptions = await dictionary._settingsController.getOptions();
            dictionary._updateCurrentEntries(currentOptions);
            const currentEntry = dictionary._dictionaryEntries[0];
            checkButton.textContent = 'Current profile';
            checkButton.disabled = false;

            resolveHeaders(/** @type {Response} */ (/** @type {unknown} */ (staleResponse)));
            await running;
            await Promise.resolve();

            expect(entries[0]._updatesAvailable.hidden).toBe(true);
            expect(entries[0].updateDownloadUrl).toBeNull();
            expect(staleResponse.body.cancel).toHaveBeenCalledOnce();
            expect(currentEntry._updatesAvailable.hidden).toBe(true);
            expect(currentEntry.updateDownloadUrl).toBeNull();
            expect(checkButton.textContent).toBe('Current profile');
            expect(checkButton.disabled).toBe(false);
        } finally {
            vi.useRealTimers();
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('names every failed provider once across aliases and clears the messages after a successful retry', async ({window}) => {
        const {harness, dictionary} = await setup(window);
        try {
            const options = await dictionary._settingsController.getOptions();
            options.dictionaries.push({...options.dictionaries[0], alias: 'Second A'});
            dictionary._updateCurrentEntries(options);
            vi.stubGlobal('fetch', vi.fn(async (url) => new Response(null, {status: url.includes('/A/') ? 404 : 503})));
            const errors = /** @type {HTMLElement} */ (window.document.querySelector('#dictionary-error'));
            await dictionary._checkForUpdates();
            expect(errors.hidden).toBe(false);
            expect([...errors.children].map(({textContent}) => textContent)).toEqual([
                expect.stringMatching(/^A\b.*404/u), expect.stringMatching(/^B\b.*503/u),
            ]);

            vi.stubGlobal('fetch', vi.fn(async (url) => indexResponse(url.includes('/A/') ? 'A' : 'B')));
            await dictionary._checkForUpdates();
            expect(errors.hidden).toBe(true);
            expect(errors.childElementCount).toBe(0);
        } finally {
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });

    domTest('rejects non-ok index responses even when their JSON advertises a newer revision', async ({window}) => {
        const {harness, dictionary, entries, checkButton} = await setup(window);
        try {
            const cancelBody = vi.fn().mockResolvedValue(void 0);
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
                ok: false,
                status: 500,
                json: async () => ({title: 'A', revision: '99', format: 3}),
                body: {cancel: cancelBody},
            }));
            await dictionary._checkForUpdates();
            expect(entries[0]._updatesAvailable.hidden).toBe(true);
            expect(entries[0].updateDownloadUrl).toBeNull();
            expect(checkButton.textContent).toBe('Check failed');
            expect(checkButton.disabled).toBe(false);
            expect(cancelBody).toHaveBeenCalledTimes(2);
        } finally {
            harness.cleanup();
            vi.unstubAllGlobals();
        }
    });
});
