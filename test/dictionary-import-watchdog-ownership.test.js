/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
import {DictionaryImportController} from '../ext/js/pages/settings/dictionary-import-controller.js';
import {DictionaryController} from '../ext/js/pages/settings/dictionary-controller.js';
import {SettingsController} from '../ext/js/pages/settings/settings-controller.js';
import {deferPromise} from '../ext/js/core/utilities.js';

/** @returns {{controller: DictionaryImportController, recover: ReturnType<typeof vi.fn>}} */
function fixture() {
    const controller = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
    const recover = vi.fn();
    Reflect.set(controller, '_forceRecoverHungImportSession', recover);
    return {controller, recover};
}

describe('progress-aware import watchdog ownership', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    });
    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('missing and superseded import handlers settle their settings requests', async () => {
        const {controller} = fixture();
        const settings = new SettingsController(/** @type {import('../ext/js/application.js').Application} */ ({}));
        await expect(settings.importDictionaryFromFile([], null)).resolves.toMatchObject({ok: false, importedTitles: []});
        await expect(settings.importDictionaryFromUrl('unused', null)).resolves.toMatchObject({ok: false, importedTitles: []});
        await expect(settings.downloadDictionaryFromUrl('unused')).resolves.toBeNull();
        settings.on('importDictionaryFromFile', controller._onEventImportDictionaryFromFile.bind(controller));
        controller.importFiles = async () => {};
        await expect(settings.importDictionaryFromFile([], null)).resolves.toMatchObject({ok: false, importedTitles: []});
    });

    test('delete deadline covers a hung notification and releases the listener', async () => {
        const queue = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
        const triggerDatabaseUpdated = vi.fn(() => new Promise(() => {}));
        Reflect.set(queue, '_settingsController', {application: {api: {triggerDatabaseUpdated}}});
        const outcome = expect(queue._awaitDictionaryRefresh('Book', 'delete')).rejects.toThrow('Timed out waiting');
        await vi.advanceTimersByTimeAsync(180_000);
        await outcome;
        expect(queue._onDictionariesUpdate).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('success releases the pending watchdog timer', async () => {
        const {controller, recover} = fixture();
        await controller._runImportWithWatchdog(Promise.resolve(), 'Import');
        expect(vi.getTimerCount()).toBe(0);
        expect(recover).not.toHaveBeenCalled();
    });

    test.each(['Storage failed', 'Provider did not complete within its own budget'])('ordinary error %s cannot force recovery', async (message) => {
        const {controller, recover} = fixture();
        const error = new Error(message);
        await expect(controller._runImportWithWatchdog(Promise.reject(error), 'Import')).rejects.toBe(error);
        expect(recover).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('idle deadline recovers once and releases its timer', async () => {
        const {controller, recover} = fixture();
        const pending = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
        const result = controller._runImportWithWatchdog(pending.promise, 'Import').catch((error) => error);
        await vi.advanceTimersByTimeAsync(180_000);
        const error = await result;
        expect(error.message).toContain('without progress');
        expect(recover).toHaveBeenCalledOnce();
        expect(recover).toHaveBeenCalledWith(error, 'Import');
        expect(vi.getTimerCount()).toBe(0);
        pending.resolve();
    });

    test.each(['superseded', 'released'])('an old deadline cannot force recovery after ownership is %s', async (state) => {
        const {controller, recover} = fixture();
        Reflect.set(controller, '_activeImportRunGeneration', 1);
        Reflect.set(controller, '_activeImportOwnerId', 'old');
        const result = controller._runImportWithWatchdog(new Promise(() => {}), 'Old import').catch((error) => error);
        Reflect.set(controller, '_activeImportOwnerId', state === 'released' ? undefined : 'new');
        if (state === 'superseded') { Reflect.set(controller, '_activeImportRunGeneration', 2); }
        await vi.advanceTimersByTimeAsync(180_000);
        expect((await result).message).toContain('without progress');
        expect(recover).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('forward progress renews the idle budget', async () => {
        const {controller, recover} = fixture();
        const pending = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
        const tracker = {lastActivityTime: 0, lastForwardProgressTime: 0};
        const result = controller._runImportWithWatchdog(pending.promise, 'Import', tracker);
        await vi.advanceTimersByTimeAsync(179_000);
        tracker.lastForwardProgressTime = Date.now();
        await vi.advanceTimersByTimeAsync(179_000);
        expect(recover).not.toHaveBeenCalled();
        pending.resolve();
        await result;
        expect(vi.getTimerCount()).toBe(0);
    });

    test.each(['url', 'file'])('replacement by %s waits through sustained progress past three minutes', async (source) => {
        const {controller, recover} = fixture();
        const settings = new SettingsController(/** @type {import('../ext/js/application.js').Application} */ ({}));
        const queue = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
        const pending = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
        const tracker = {lastActivityTime: 0, lastForwardProgressTime: 0};
        const validate = vi.fn();
        Object.assign(queue, {
            _settingsController: settings,
            _dictionaries: [{title: 'Book'}],
            _clearMutationErrors: vi.fn(),
            _validateUpdatedDictionaryState: validate,
            _recoverTimedOutUpdateState: vi.fn().mockResolvedValue(false),
        });
        Reflect.set(settings, 'getOptionsFull', async () => ({profiles: []}));
        settings.on('importDictionaryFromFile', controller._onEventImportDictionaryFromFile.bind(controller));
        settings.on('importDictionaryFromUrl', controller._onEventImportDictionaryFromUrl.bind(controller));
        const run = async (/** @type {unknown} */ _source, /** @type {unknown} */ _profiles, /** @type {import('settings-controller').ImportDictionaryDoneCallback} */ done) => {
            await controller._runImportWithWatchdog(pending.promise, 'Replacement', tracker);
            await done?.({ok: true, errors: [], importedTitles: ['Book']});
        };
        Object.assign(controller, {importFiles: run, importFilesFromURLs: run});
        const work = source === 'url' ?
queue._updateDictionary('Book', 'https://example.invalid/book.zip') :
            queue._reimportDictionaryFromFiles('Book', [new File([], 'Book.zip')]);
        const outcome = work.catch((error) => error);
        await vi.advanceTimersByTimeAsync(150_000);
        tracker.lastForwardProgressTime = Date.now();
        await vi.advanceTimersByTimeAsync(60_000);
        pending.resolve();
        expect(await outcome).toBeUndefined();
        expect(recover).not.toHaveBeenCalled();
        expect(validate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('continued progress respects the absolute two-hour deadline', async () => {
        const {controller, recover} = fixture();
        const pending = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
        const tracker = {lastActivityTime: 0, lastForwardProgressTime: 0};
        const activity = setInterval(() => { tracker.lastForwardProgressTime = Date.now(); }, 60_000);
        const result = controller._runImportWithWatchdog(pending.promise, 'Import', tracker).catch((error) => error);
        await vi.advanceTimersByTimeAsync(7_200_000);
        clearInterval(activity);
        const error = await result;
        expect(error.message).toContain('7200000ms');
        expect(recover).toHaveBeenCalledOnce();
        expect(recover).toHaveBeenCalledWith(error, 'Import');
        expect(vi.getTimerCount()).toBe(0);
        pending.resolve();
    });
});
