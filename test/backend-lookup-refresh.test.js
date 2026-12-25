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

import {describe, expect, test, vi} from 'vitest';
import {Backend} from '../ext/js/background/backend.js';
import {DictionaryDatabaseProxy} from '../ext/js/background/offscreen-proxy.js';

const messageSender = /** @type {chrome.runtime.MessageSender} */ (/** @type {unknown} */ ({}));

function createRefreshGate() {
    /** @type {(value?: unknown) => void} */
    let resolve = () => {};
    const promise = new Promise((r) => {
        resolve = r;
    });
    return {promise, resolve};
}

/**
 * @returns {Promise<void>}
 */
function waitForTaskQueue() {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

describe('Backend lookup refresh gating', () => {
    test('terms lookup waits for dictionary mutation to settle before querying translator', async () => {
        const mutationGate = createRefreshGate();
        const findTerms = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 2});
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', mutationGate.promise);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_translator', {findTerms});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            general: {resultOutputMode: 'group', maxResults: 32},
            dictionaries: [],
        }));
        Reflect.set(backend, '_getTranslatorFindTermsOptions', vi.fn().mockReturnValue({enabledDictionaryMap: new Map()}));
        Reflect.set(backend, '_hasInstalledDictionaries', vi.fn().mockResolvedValue(false));

        const promise = Backend.prototype._onApiTermsFind.call(backend, {
            text: '暗記',
            details: {},
            optionsContext: {depth: 0, url: 'https://example.test/'},
        }, messageSender);
        await Promise.resolve();

        expect(findTerms).not.toHaveBeenCalled();

        Reflect.set(backend, '_dictionaryMutationPromise', null);
        mutationGate.resolve();
        await promise;

        expect(findTerms).toHaveBeenCalledOnce();
        expect(findTerms.mock.calls[0]?.[3]).toBe(32);
    });

    test('terms lookup waits for dictionary refresh to settle before querying translator', async () => {
        const refreshGate = createRefreshGate();
        const findTerms = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 2});
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryRefreshPromise', refreshGate.promise);
        Reflect.set(backend, '_translator', {findTerms});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            general: {resultOutputMode: 'group', maxResults: 32},
            dictionaries: [],
        }));
        Reflect.set(backend, '_getTranslatorFindTermsOptions', vi.fn().mockReturnValue({enabledDictionaryMap: new Map()}));
        Reflect.set(backend, '_hasInstalledDictionaries', vi.fn().mockResolvedValue(false));

        const promise = Backend.prototype._onApiTermsFind.call(backend, {
            text: '暗記',
            details: {},
            optionsContext: {depth: 0, url: 'https://example.test/'},
        }, messageSender);
        await Promise.resolve();

        expect(findTerms).not.toHaveBeenCalled();

        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        refreshGate.resolve();
        await promise;

        expect(findTerms).toHaveBeenCalledOnce();
    });

    test('terms lookup waits for import-mode transition to settle before querying translator', async () => {
        const importModeGate = createRefreshGate();
        const findTerms = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 2});
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', null);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_setDictionaryImportModePromise', importModeGate.promise);
        Reflect.set(backend, '_dictionaryImportModeActive', false);
        Reflect.set(backend, '_deferredDictionaryRefreshDuringImport', false);
        Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', []);
        Reflect.set(backend, '_translator', {findTerms});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            general: {resultOutputMode: 'group', maxResults: 32},
            dictionaries: [],
        }));
        Reflect.set(backend, '_getTranslatorFindTermsOptions', vi.fn().mockReturnValue({enabledDictionaryMap: new Map()}));
        Reflect.set(backend, '_hasInstalledDictionaries', vi.fn().mockResolvedValue(false));

        const promise = Backend.prototype._onApiTermsFind.call(backend, {
            text: '暗記',
            details: {},
            optionsContext: {depth: 0, url: 'https://example.test/'},
        }, messageSender);
        await Promise.resolve();

        expect(findTerms).not.toHaveBeenCalled();

        Reflect.set(backend, '_setDictionaryImportModePromise', null);
        importModeGate.resolve();
        await promise;

        expect(findTerms).toHaveBeenCalledOnce();
    });

    test('terms lookup flushes pending dictionary refresh before querying translator', async () => {
        const findTerms = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 2});
        const refreshDictionaryDatabaseAfterUpdate = vi.fn().mockResolvedValue(void 0);
        const sendMessageAllTabsIgnoreResponse = vi.fn();
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', null);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryImportModeActive', false);
        Reflect.set(backend, '_deferredDictionaryRefreshDuringImport', true);
        Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', [{type: 'dictionary', cause: 'import'}]);
        Reflect.set(backend, '_setDictionaryImportModePromise', null);
        Reflect.set(backend, '_dictionaryRefreshRetryTimer', null);
        Reflect.set(backend, '_dictionaryRefreshRetryAttempt', 0);
        Reflect.set(backend, '_translator', {findTerms});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', refreshDictionaryDatabaseAfterUpdate);
        Reflect.set(backend, '_sendMessageAllTabsIgnoreResponse', sendMessageAllTabsIgnoreResponse);
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            general: {resultOutputMode: 'group', maxResults: 32},
            dictionaries: [],
        }));
        Reflect.set(backend, '_getTranslatorFindTermsOptions', vi.fn().mockReturnValue({enabledDictionaryMap: new Map()}));
        Reflect.set(backend, '_hasInstalledDictionaries', vi.fn().mockResolvedValue(false));

        await Backend.prototype._onApiTermsFind.call(backend, {
            text: '暗記',
            details: {},
            optionsContext: {depth: 0, url: 'https://example.test/'},
        }, messageSender);

        expect(refreshDictionaryDatabaseAfterUpdate).toHaveBeenCalledOnce();
        expect(sendMessageAllTabsIgnoreResponse).toHaveBeenCalledWith({
            action: 'applicationDatabaseUpdated',
            params: {type: 'dictionary', cause: 'import'},
        });
        expect(Reflect.get(backend, '_deferredDictionaryRefreshDuringImport')).toBe(false);
        expect(Reflect.get(backend, '_pendingDatabaseUpdatedNotifications')).toStrictEqual([]);
        expect(findTerms).toHaveBeenCalledOnce();
        expect(refreshDictionaryDatabaseAfterUpdate.mock.invocationCallOrder[0]).toBeLessThan(findTerms.mock.invocationCallOrder[0]);
    });

    test('terms lookup still queries translator when pending dictionary refresh retry fails', async () => {
        vi.useFakeTimers();
        try {
            const findTerms = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 2});
            const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
            Reflect.set(backend, '_dictionaryMutationPromise', null);
            Reflect.set(backend, '_dictionaryRefreshPromise', null);
            Reflect.set(backend, '_dictionaryImportModeActive', false);
            Reflect.set(backend, '_deferredDictionaryRefreshDuringImport', true);
            Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', [{type: 'dictionary', cause: 'delete'}]);
            Reflect.set(backend, '_setDictionaryImportModePromise', null);
            Reflect.set(backend, '_dictionaryRefreshRetryTimer', null);
            Reflect.set(backend, '_dictionaryRefreshRetryAttempt', 0);
            Reflect.set(backend, '_translator', {findTerms});
            Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
            Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', vi.fn().mockRejectedValue(new Error('refresh failed')));
            Reflect.set(backend, '_sendMessageAllTabsIgnoreResponse', vi.fn());
            Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
                general: {resultOutputMode: 'group', maxResults: 32},
                dictionaries: [],
            }));
            Reflect.set(backend, '_getTranslatorFindTermsOptions', vi.fn().mockReturnValue({enabledDictionaryMap: new Map()}));
            Reflect.set(backend, '_hasInstalledDictionaries', vi.fn().mockResolvedValue(false));

            await Backend.prototype._onApiTermsFind.call(backend, {
                text: '暗記',
                details: {},
                optionsContext: {depth: 0, url: 'https://example.test/'},
            }, messageSender);

            expect(findTerms).toHaveBeenCalledOnce();
            expect(Reflect.get(backend, '_deferredDictionaryRefreshDuringImport')).toBe(true);
            expect(Reflect.get(backend, '_pendingDatabaseUpdatedNotifications')).toStrictEqual([{type: 'dictionary', cause: 'delete'}]);
            expect(Reflect.get(backend, '_dictionaryRefreshRetryTimer')).not.toBe(null);
        } finally {
            vi.clearAllTimers();
            vi.useRealTimers();
        }
    });

    test('ordinary empty terms lookup does not restart the dictionary database', async () => {
        const findTerms = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 2});
        const refreshDictionaryDatabaseAfterUpdate = vi.fn().mockRejectedValue(new Error('refresh failed'));
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', null);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_translator', {findTerms});
        Reflect.set(backend, '_dictionaryDatabase', {getDictionaryInfo: vi.fn().mockResolvedValue([{title: 'JMdict'}])});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', refreshDictionaryDatabaseAfterUpdate);
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            general: {resultOutputMode: 'group', maxResults: 32},
            dictionaries: [{name: 'JMdict', enabled: true}],
        }));
        Reflect.set(backend, '_getTranslatorFindTermsOptions', vi.fn().mockReturnValue({
            enabledDictionaryMap: new Map([['JMdict', {
                index: 0,
                alias: 'JMdict',
                allowSecondarySearches: false,
                partsOfSpeechFilter: true,
                useDeinflections: true,
            }]]),
        }));

        const result = await Backend.prototype._onApiTermsFind.call(backend, {
            text: '暗記',
            details: {},
            optionsContext: {depth: 0, url: 'https://example.test/'},
        }, messageSender);

        expect(result).toStrictEqual({dictionaryEntries: [], originalTextLength: 2});
        expect(findTerms).toHaveBeenCalledOnce();
        expect(refreshDictionaryDatabaseAfterUpdate).not.toHaveBeenCalled();
    });

    test('terms lookup does not wait for best-effort lookup cache warmup by default', async () => {
        const warmGate = createRefreshGate();
        const findTerms = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 2});
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', null);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryLookupWarmPromise', warmGate.promise);
        Reflect.set(backend, '_translator', {findTerms});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            general: {resultOutputMode: 'group', maxResults: 32},
            dictionaries: [],
        }));
        Reflect.set(backend, '_getTranslatorFindTermsOptions', vi.fn().mockReturnValue({enabledDictionaryMap: new Map()}));
        Reflect.set(backend, '_hasInstalledDictionaries', vi.fn().mockResolvedValue(false));

        await Backend.prototype._onApiTermsFind.call(backend, {
            text: '暗記',
            details: {},
            optionsContext: {depth: 0, url: 'https://example.test/'},
        }, messageSender);

        expect(findTerms).toHaveBeenCalledOnce();
        Reflect.set(backend, '_dictionaryLookupWarmPromise', null);
        warmGate.resolve();
    });

    test('terms lookup can explicitly wait for best-effort lookup cache warmup', async () => {
        const warmGate = createRefreshGate();
        const findTerms = vi.fn().mockResolvedValue({dictionaryEntries: [], originalTextLength: 2});
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', null);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryLookupWarmPromise', warmGate.promise);
        Reflect.set(backend, '_translator', {findTerms});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            general: {resultOutputMode: 'group', maxResults: 32},
            dictionaries: [],
        }));
        Reflect.set(backend, '_getTranslatorFindTermsOptions', vi.fn().mockReturnValue({enabledDictionaryMap: new Map()}));
        Reflect.set(backend, '_hasInstalledDictionaries', vi.fn().mockResolvedValue(false));

        const promise = Backend.prototype._onApiTermsFind.call(backend, {
            text: '暗記',
            details: {waitForLookupWarm: true},
            optionsContext: {depth: 0, url: 'https://example.test/'},
        }, messageSender);
        await Promise.resolve();

        expect(findTerms).not.toHaveBeenCalled();

        Reflect.set(backend, '_dictionaryLookupWarmPromise', null);
        warmGate.resolve();
        await promise;

        expect(findTerms).toHaveBeenCalledOnce();
    });

    test('lookup cache warmup reruns when another warm request arrives during active warmup', async () => {
        const firstWarmGate = createRefreshGate();
        const warmTermLookupCaches = vi.fn()
            .mockImplementationOnce(() => firstWarmGate.promise)
            .mockResolvedValue(void 0);
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_options', {});
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryLookupWarmPromise', null);
        Reflect.set(backend, '_dictionaryLookupWarmQueuedReason', null);
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_dictionaryDatabase', {warmTermLookupCaches});
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            dictionaries: [
                {name: 'JMdict', enabled: true},
                {name: 'JMdict', enabled: true},
                {name: 'Jitendex', enabled: false},
                {name: 'Jitendex', enabled: true},
            ],
        }));

        Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'initial-refresh');
        await waitForTaskQueue();

        expect(warmTermLookupCaches).toHaveBeenCalledTimes(1);
        expect(warmTermLookupCaches).toHaveBeenLastCalledWith(['JMdict', 'Jitendex']);

        Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'queued-refresh');
        expect(Reflect.get(backend, '_dictionaryLookupWarmQueuedReason')).toBe('queued-refresh');

        firstWarmGate.resolve();
        await waitForTaskQueue();
        await waitForTaskQueue();

        expect(warmTermLookupCaches).toHaveBeenCalledTimes(2);
        expect(warmTermLookupCaches).toHaveBeenLastCalledWith(['JMdict', 'Jitendex']);
        expect(Reflect.get(backend, '_dictionaryLookupWarmQueuedReason')).toBe(null);
    });

    test('post-import lookup warmup waits for the delay after settings changes during import', async () => {
        vi.useFakeTimers();
        try {
            const warmTermLookupCaches = vi.fn().mockResolvedValue(void 0);
            const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
            Reflect.set(backend, '_options', {});
            Reflect.set(backend, '_dictionaryImportModeActive', true);
            Reflect.set(backend, '_dictionaryRefreshPromise', null);
            Reflect.set(backend, '_dictionaryLookupWarmPromise', null);
            Reflect.set(backend, '_dictionaryLookupWarmQueuedReason', null);
            Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
            Reflect.set(backend, '_dictionaryDatabase', {warmTermLookupCaches});
            Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
                dictionaries: [{name: 'VNDB', enabled: true}],
            }));

            Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'settings-enabled-dictionaries-changed');
            expect(warmTermLookupCaches).not.toHaveBeenCalled();

            Reflect.set(backend, '_dictionaryImportModeActive', false);
            Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'dictionary-post-import-refresh');
            await vi.advanceTimersByTimeAsync(1499);
            expect(warmTermLookupCaches).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            await Reflect.get(backend, '_dictionaryLookupWarmPromise');
            expect(warmTermLookupCaches).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    test('a second import during the grace period prevents stale lookup warmup', async () => {
        vi.useFakeTimers();
        try {
            const warmTermLookupCaches = vi.fn().mockResolvedValue(void 0);
            const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
            Reflect.set(backend, '_options', {});
            Reflect.set(backend, '_dictionaryImportModeActive', false);
            Reflect.set(backend, '_dictionaryRefreshPromise', null);
            Reflect.set(backend, '_dictionaryLookupWarmPromise', null);
            Reflect.set(backend, '_dictionaryLookupWarmQueuedReason', null);
            Reflect.set(backend, '_dictionaryLookupWarmDelayTimer', null);
            Reflect.set(backend, '_dictionaryLookupWarmDelayResolve', null);
            Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
            Reflect.set(backend, '_dictionaryDatabase', {warmTermLookupCaches});
            Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
                dictionaries: [{name: 'VNDB', enabled: true}],
            }));

            Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'dictionary-post-import-refresh');
            const firstWarm = Reflect.get(backend, '_dictionaryLookupWarmPromise');
            await vi.advanceTimersByTimeAsync(1000);
            Reflect.set(backend, '_dictionaryImportModeActive', true);
            await vi.advanceTimersByTimeAsync(500);
            await firstWarm;
            expect(warmTermLookupCaches).not.toHaveBeenCalled();

            Reflect.set(backend, '_dictionaryImportModeActive', false);
            Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'dictionary-post-import-refresh');
            const secondWarm = Reflect.get(backend, '_dictionaryLookupWarmPromise');
            await vi.advanceTimersByTimeAsync(1500);
            await secondWarm;
            expect(warmTermLookupCaches).toHaveBeenCalledOnce();
        } finally {
            vi.useRealTimers();
        }
    });

    test('settings changes during the grace period re-resolve enabled dictionaries', async () => {
        vi.useFakeTimers();
        try {
            const warmTermLookupCaches = vi.fn().mockResolvedValue(void 0);
            let profileOptions = {dictionaries: [{name: 'VNDB', enabled: true}]};
            const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
            Reflect.set(backend, '_options', {});
            Reflect.set(backend, '_dictionaryImportModeActive', false);
            Reflect.set(backend, '_dictionaryRefreshPromise', null);
            Reflect.set(backend, '_dictionaryLookupWarmPromise', null);
            Reflect.set(backend, '_dictionaryLookupWarmQueuedReason', null);
            Reflect.set(backend, '_dictionaryLookupWarmDelayTimer', null);
            Reflect.set(backend, '_dictionaryLookupWarmDelayResolve', null);
            Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
            Reflect.set(backend, '_dictionaryDatabase', {warmTermLookupCaches});
            Reflect.set(backend, '_getProfileOptions', vi.fn().mockImplementation(() => profileOptions));

            Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'dictionary-post-import-refresh');
            const pendingWarm = Reflect.get(backend, '_dictionaryLookupWarmPromise');
            await vi.advanceTimersByTimeAsync(500);
            profileOptions = {dictionaries: []};
            Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'settings-enabled-dictionaries-changed');
            await pendingWarm;

            expect(warmTermLookupCaches).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    test('normal user-enabled lookup cache warmup remains immediate', async () => {
        const warmTermLookupCaches = vi.fn().mockResolvedValue(void 0);
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_options', {});
        Reflect.set(backend, '_dictionaryImportModeActive', false);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryLookupWarmPromise', null);
        Reflect.set(backend, '_dictionaryLookupWarmQueuedReason', null);
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_dictionaryDatabase', {warmTermLookupCaches});
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            dictionaries: [{name: 'VNDB', enabled: true}],
        }));

        Backend.prototype._warmEnabledDictionaryLookupCaches.call(backend, 'settings-enabled-dictionaries-changed');
        await waitForTaskQueue();

        expect(warmTermLookupCaches).toHaveBeenCalledOnce();
    });

    test('dictionary refresh uses proxy refreshConnection without duplicate offscreen refresh', async () => {
        const refreshConnection = vi.fn().mockResolvedValue(void 0);
        const sendMessagePromise = vi.fn().mockResolvedValue(void 0);
        const warmEnabledDictionaryLookupCaches = vi.fn();
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryImportModeActive', false);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryRefreshQueued', false);
        Reflect.set(backend, '_offscreen', {sendMessagePromise});
        Reflect.set(backend, '_dictionaryDatabase', {refreshConnection});
        Reflect.set(backend, '_warmEnabledDictionaryLookupCaches', warmEnabledDictionaryLookupCaches);

        await Backend.prototype._refreshDictionaryDatabaseAfterUpdate.call(backend);

        expect(sendMessagePromise).not.toHaveBeenCalled();
        expect(refreshConnection).toHaveBeenCalledOnce();
        expect(warmEnabledDictionaryLookupCaches).toHaveBeenCalledWith('dictionary-refresh-after-update');
    });

    test('post-import refresh adopts the active worker connection', async () => {
        const adoptCurrentConnectionAfterImport = vi.fn().mockResolvedValue(void 0);
        const refreshConnection = vi.fn().mockResolvedValue(void 0);
        const warmEnabledDictionaryLookupCaches = vi.fn();
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryImportModeActive', false);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryRefreshQueued', false);
        Reflect.set(backend, '_dictionaryDatabase', {adoptCurrentConnectionAfterImport, refreshConnection});
        Reflect.set(backend, '_warmEnabledDictionaryLookupCaches', warmEnabledDictionaryLookupCaches);

        await Backend.prototype._refreshDictionaryDatabaseAfterUpdate.call(backend, {
            reuseActiveImportConnection: true,
        });

        expect(adoptCurrentConnectionAfterImport).toHaveBeenCalledOnce();
        expect(refreshConnection).not.toHaveBeenCalled();
        expect(warmEnabledDictionaryLookupCaches).toHaveBeenCalledWith('dictionary-import-connection-adopted');
    });

    test('failed post-import connection adoption falls back to reopen', async () => {
        const adoptCurrentConnectionAfterImport = vi.fn().mockRejectedValue(new Error('worker restarted'));
        const refreshConnection = vi.fn().mockResolvedValue(void 0);
        const warmEnabledDictionaryLookupCaches = vi.fn();
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryImportModeActive', false);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryRefreshQueued', false);
        Reflect.set(backend, '_dictionaryDatabase', {adoptCurrentConnectionAfterImport, refreshConnection});
        Reflect.set(backend, '_warmEnabledDictionaryLookupCaches', warmEnabledDictionaryLookupCaches);

        await Backend.prototype._refreshDictionaryDatabaseAfterUpdate.call(backend, {
            reuseActiveImportConnection: true,
        });

        expect(adoptCurrentConnectionAfterImport).toHaveBeenCalledOnce();
        expect(refreshConnection).toHaveBeenCalledOnce();
        expect(warmEnabledDictionaryLookupCaches).toHaveBeenCalledWith('dictionary-post-import-refresh');
    });

    test('dictionary refresh fallback continues when direct offscreen refresh fails', async () => {
        const sendMessagePromise = vi.fn().mockRejectedValue(new Error('offscreen refresh failed'));
        const warmEnabledDictionaryLookupCaches = vi.fn();
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryImportModeActive', false);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_dictionaryRefreshQueued', false);
        Reflect.set(backend, '_offscreen', {sendMessagePromise});
        Reflect.set(backend, '_dictionaryDatabase', {isPrepared: vi.fn().mockReturnValue(false)});
        Reflect.set(backend, '_warmEnabledDictionaryLookupCaches', warmEnabledDictionaryLookupCaches);

        await Backend.prototype._refreshDictionaryDatabaseAfterUpdate.call(backend);

        expect(sendMessagePromise).toHaveBeenCalledWith({action: 'databaseRefreshOffscreen'});
        expect(warmEnabledDictionaryLookupCaches).toHaveBeenCalledWith('dictionary-refresh-after-update');
    });

    test('kanji lookup waits for dictionary refresh to settle before querying translator', async () => {
        const refreshGate = createRefreshGate();
        const findKanji = vi.fn().mockResolvedValue([]);
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryRefreshPromise', refreshGate.promise);
        Reflect.set(backend, '_translator', {findKanji});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_getProfileOptions', vi.fn().mockReturnValue({
            general: {maxResults: 32},
        }));
        Reflect.set(backend, '_getTranslatorFindKanjiOptions', vi.fn().mockReturnValue({}));

        const promise = Backend.prototype._onApiKanjiFind.call(backend, {
            text: '暗',
            optionsContext: {depth: 0, url: 'https://example.test/'},
        }, messageSender);
        await Promise.resolve();

        expect(findKanji).not.toHaveBeenCalled();

        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        refreshGate.resolve();
        await promise;

        expect(findKanji).toHaveBeenCalledOnce();
    });

    test('term frequencies wait for dictionary refresh to settle before querying translator', async () => {
        const refreshGate = createRefreshGate();
        const getTermFrequencies = vi.fn().mockResolvedValue([]);
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryRefreshPromise', refreshGate.promise);
        Reflect.set(backend, '_translator', {getTermFrequencies});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));

        const promise = Backend.prototype._onApiGetTermFrequencies.call(backend, {
            termReadingList: [{term: '暗記', reading: 'あんき'}],
            dictionaries: ['JMdict'],
        }, messageSender);
        await Promise.resolve();

        expect(getTermFrequencies).not.toHaveBeenCalled();

        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        refreshGate.resolve();
        await promise;

        expect(getTermFrequencies).toHaveBeenCalledOnce();
    });

    test('term frequencies wait for dictionary mutation to settle before querying translator', async () => {
        const mutationGate = createRefreshGate();
        const getTermFrequencies = vi.fn().mockResolvedValue([]);
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', mutationGate.promise);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_translator', {getTermFrequencies});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));

        const promise = Backend.prototype._onApiGetTermFrequencies.call(backend, {
            termReadingList: [{term: '暗記', reading: 'あんき'}],
            dictionaries: ['JMdict'],
        }, messageSender);
        await Promise.resolve();

        expect(getTermFrequencies).not.toHaveBeenCalled();

        Reflect.set(backend, '_dictionaryMutationPromise', null);
        mutationGate.resolve();
        await promise;

        expect(getTermFrequencies).toHaveBeenCalledOnce();
    });

    test('media fetch waits for dictionary mutation to settle before querying the database', async () => {
        const mutationGate = createRefreshGate();
        const getMedia = vi.fn().mockResolvedValue([]);
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', mutationGate.promise);
        Reflect.set(backend, '_dictionaryRefreshPromise', null);
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_dictionaryDatabase', {getMedia});

        const promise = Backend.prototype._onApiGetMedia.call(backend, {
            targets: [{dictionary: 'JMdict', path: 'image.png'}],
        }, messageSender);
        await Promise.resolve();

        expect(getMedia).not.toHaveBeenCalled();

        Reflect.set(backend, '_dictionaryMutationPromise', null);
        mutationGate.resolve();
        await promise;

        expect(getMedia).toHaveBeenCalledOnce();
    });

    test('delete dictionary refreshes the backend dictionary connection before returning', async () => {
        const deleteDictionary = vi.fn().mockResolvedValue(void 0);
        const refreshDictionaryDatabaseAfterUpdate = vi.fn().mockResolvedValue(void 0);
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryMutationPromise', null);
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        Reflect.set(backend, '_dictionaryDatabase', {deleteDictionary});
        Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', refreshDictionaryDatabaseAfterUpdate);

        await Backend.prototype._onApiDeleteDictionaryByTitle.call(backend, {dictionaryTitle: 'JMdict'}, messageSender);

        expect(deleteDictionary).toHaveBeenCalledOnce();
        expect(refreshDictionaryDatabaseAfterUpdate).toHaveBeenCalledOnce();
    });

    test('import-mode exit ensures non-proxy databases are prepared before adopting connection', async () => {
        const ensureReady = vi.fn().mockResolvedValue(void 0);
        const refreshAfterUpdate = vi.fn().mockResolvedValue(void 0);
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryImportModeActive', true);
        Reflect.set(backend, '_dictionaryImportOwners', new Set(['owner-1']));
        Reflect.set(backend, '_setDictionaryImportModePromise', null);
        Reflect.set(backend, '_deferredDictionaryRefreshDuringImport', false);
        Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', [{type: 'dictionary', cause: 'import'}]);
        Reflect.set(backend, '_databaseUpdatedNotificationGeneration', 1);
        Reflect.set(backend, '_dictionaryCacheInvalidationGeneration', 0);
        Reflect.set(backend, '_dictionaryCacheInvalidationCompletedGeneration', 0);
        Reflect.set(backend, '_dictionaryDatabase', {adoptCurrentConnectionAfterImport: vi.fn().mockResolvedValue(void 0)});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', ensureReady);
        Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', refreshAfterUpdate);
        Reflect.set(backend, '_sendApplicationDatabaseUpdated', vi.fn());
        Reflect.set(backend, '_clearDictionaryRefreshRetry', vi.fn());
        Reflect.set(backend, '_setTermContentOptimizationHold', vi.fn());

        await Backend.prototype._setDictionaryImportMode.call(backend, false, 'owner-1');
        expect(ensureReady).toHaveBeenCalledOnce();
        expect(refreshAfterUpdate).toHaveBeenCalledWith({reuseActiveImportConnection: true});

        // An unprepared DictionaryDatabaseProxy still calls _ensureDictionaryDatabaseReady so
        // runtime diagnostics / fallback-storage state are populated.
        const coldProxyEnsureReady = vi.fn().mockResolvedValue(void 0);
        const coldProxyRefreshAfterUpdate = vi.fn().mockResolvedValue(void 0);
        const coldProxyDb = new DictionaryDatabaseProxy(/** @type {never} */ ({}));
        Reflect.set(backend, '_dictionaryImportModeActive', true);
        Reflect.set(backend, '_dictionaryImportOwners', new Set(['owner-2']));
        Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', [{type: 'dictionary', cause: 'import'}]);
        Reflect.set(backend, '_dictionaryDatabase', coldProxyDb);
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', coldProxyEnsureReady);
        Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', coldProxyRefreshAfterUpdate);

        await Backend.prototype._setDictionaryImportMode.call(backend, false, 'owner-2');
        expect(coldProxyEnsureReady).toHaveBeenCalledOnce();
        expect(coldProxyRefreshAfterUpdate).toHaveBeenCalledWith({reuseActiveImportConnection: true});

        // A prepared DictionaryDatabaseProxy skips redundant pre-adoption prepare IPCs on import-only exit.
        const proxyEnsureReady = vi.fn().mockResolvedValue(void 0);
        const proxyRefreshAfterUpdate = vi.fn().mockResolvedValue(void 0);
        const proxyDb = new DictionaryDatabaseProxy(/** @type {never} */ ({}));
        Reflect.set(proxyDb, '_isPrepared', true);
        Reflect.set(backend, '_dictionaryImportModeActive', true);
        Reflect.set(backend, '_dictionaryImportOwners', new Set(['owner-3']));
        Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', [{type: 'dictionary', cause: 'import'}]);
        Reflect.set(backend, '_dictionaryDatabase', proxyDb);
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', proxyEnsureReady);
        Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', proxyRefreshAfterUpdate);

        await Backend.prototype._setDictionaryImportMode.call(backend, false, 'owner-3');
        expect(proxyEnsureReady).not.toHaveBeenCalled();
        expect(proxyRefreshAfterUpdate).toHaveBeenCalledWith({reuseActiveImportConnection: true});
    });

    test('releases leaked ownerId optimization hold when anonymous retry succeeds after failed import-mode exit refresh', async () => {
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryImportModeActive', true);
        Reflect.set(backend, '_dictionaryImportOwners', new Set(['owner-fail']));
        Reflect.set(backend, '_ownedDictionaryImports', new Map());
        Reflect.set(backend, '_termContentOptimizationHolds', new Set(['owner-fail']));
        Reflect.set(backend, '_pendingOptimizationHoldReleases', new Set());
        Reflect.set(backend, '_setDictionaryImportModePromise', null);
        Reflect.set(backend, '_deferredDictionaryRefreshDuringImport', true);
        Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', [{type: 'dictionary', cause: 'import'}]);
        Reflect.set(backend, '_databaseUpdatedNotificationGeneration', 1);
        Reflect.set(backend, '_dictionaryCacheInvalidationGeneration', 0);
        Reflect.set(backend, '_dictionaryCacheInvalidationCompletedGeneration', 0);
        Reflect.set(backend, '_dictionaryDatabase', {});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn().mockResolvedValue(void 0));
        const refreshAfterUpdate = vi.fn()
            .mockRejectedValueOnce(new Error('transient refresh failure'))
            .mockResolvedValueOnce(void 0);
        Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', refreshAfterUpdate);
        Reflect.set(backend, '_sendApplicationDatabaseUpdated', vi.fn());
        Reflect.set(backend, '_clearDictionaryRefreshRetry', vi.fn());
        Reflect.set(backend, '_scheduleDictionaryRefreshRetry', vi.fn());
        Reflect.set(backend, '_syncTermContentOptimizationState', vi.fn());
        Reflect.set(backend, '_clearTextParseCache', vi.fn());

        await expect(Backend.prototype._setDictionaryImportMode.call(backend, false, 'owner-fail', false))
            .rejects.toThrow('transient refresh failure');
        expect(Reflect.get(backend, '_termContentOptimizationHolds').has('owner-fail')).toBe(true);

        // Anonymous retry (as invoked by _scheduleDictionaryRefreshRetry / _flushPendingDictionaryRefreshBeforeLookup)
        // must drain the deferred owner-fail hold release once refresh succeeds.
        await Backend.prototype._setDictionaryImportMode.call(backend, false);
        expect(Reflect.get(backend, '_termContentOptimizationHolds').has('owner-fail')).toBe(false);
        expect(Reflect.get(backend, '_termContentOptimizationHolds').size).toBe(0);
    });

    test('recomputes reuseActiveImportConnection after awaiting _ensureDictionaryDatabaseReady when a delete arrives mid-exit', async () => {
        const backend = /** @type {Backend} */ (/** @type {unknown} */ (Object.create(Backend.prototype)));
        Reflect.set(backend, '_dictionaryImportModeActive', true);
        Reflect.set(backend, '_dictionaryImportOwners', new Set(['owner-race']));
        Reflect.set(backend, '_ownedDictionaryImports', new Map());
        Reflect.set(backend, '_termContentOptimizationHolds', new Set());
        Reflect.set(backend, '_pendingOptimizationHoldReleases', new Set());
        Reflect.set(backend, '_setDictionaryImportModePromise', null);
        Reflect.set(backend, '_deferredDictionaryRefreshDuringImport', true);
        Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', [{type: 'dictionary', cause: 'import'}]);
        Reflect.set(backend, '_databaseUpdatedNotificationGeneration', 1);
        Reflect.set(backend, '_dictionaryCacheInvalidationGeneration', 0);
        Reflect.set(backend, '_dictionaryCacheInvalidationCompletedGeneration', 0);
        Reflect.set(backend, '_dictionaryDatabase', {});
        Reflect.set(backend, '_ensureDictionaryDatabaseReady', vi.fn(async () => {
            // Simulate a concurrent delete arriving while _ensureDictionaryDatabaseReady is awaiting.
            Reflect.set(backend, '_pendingDatabaseUpdatedNotifications', [{type: 'dictionary', cause: 'delete'}]);
            Reflect.set(backend, '_databaseUpdatedNotificationGeneration', 2);
        }));
        const refreshAfterUpdate = vi.fn().mockResolvedValue(void 0);
        Reflect.set(backend, '_refreshDictionaryDatabaseAfterUpdate', refreshAfterUpdate);
        Reflect.set(backend, '_sendApplicationDatabaseUpdated', vi.fn());
        Reflect.set(backend, '_clearDictionaryRefreshRetry', vi.fn());
        Reflect.set(backend, '_scheduleDictionaryRefreshRetry', vi.fn());
        Reflect.set(backend, '_syncTermContentOptimizationState', vi.fn());
        Reflect.set(backend, '_clearTextParseCache', vi.fn());

        await Backend.prototype._setDictionaryImportMode.call(backend, false, 'owner-race', false);
        expect(refreshAfterUpdate).toHaveBeenCalledWith({reuseActiveImportConnection: false});
    });
});
