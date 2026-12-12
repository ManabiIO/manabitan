/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {describe, expect, test, vi} from 'vitest';
import {DictionaryController} from '../ext/js/pages/settings/dictionary-controller.js';

/**
 * @param {string} name
 * @returns {Function}
 */
function method(name) {
    const value = Reflect.get(DictionaryController.prototype, name);
    if (typeof value !== 'function') { throw new Error(`Missing controller method: ${name}`); }
    return value;
}

/** @returns {DictionaryController} */
function controller() {
    const value = /** @type {DictionaryController} */ (Object.create(DictionaryController.prototype));
    Reflect.set(value, '_isTaskQueueRunning', false);
    return value;
}

describe('DictionaryController active and pending tasks', () => {
    test.each(['integrity', 'updates'])('keeps confirmed work pending until the %s check settles', async (check) => {
        const value = controller();
        const gate = Promise.withResolvers();
        const update = vi.fn().mockResolvedValue(void 0);
        Object.assign(value, {
            _dictionaryTaskQueue: [],
            _dictionaries: [],
            _dictionaryEntries: [{dictionaryTitle: 'Book', checkForUpdate: () => gate.promise}],
            _settingsController: {application: {api: {getDictionaryCounts: () => gate.promise}}},
            _clearMutationErrors: vi.fn(),
            _setButtonsEnabled: vi.fn(),
            _checkUpdatesButton: null,
            _setCounts: vi.fn(),
            _updateDictionary: update,
        });
        const running = check === 'updates' ? value._checkForUpdates() : value._checkIntegrity();
        value._enqueueTask({type: 'update', dictionaryTitle: 'Book', downloadUrl: 'first'});
        value._enqueueTask({type: 'update', dictionaryTitle: 'Book', downloadUrl: 'latest'});
        expect(update).not.toHaveBeenCalled();
        gate.resolve(check === 'updates' ? true : {counts: [], total: {}});
        await running;
        expect(update).toHaveBeenCalledExactlyOnceWith('Book', 'latest');
        expect(value.isDictionaryInTaskQueue('Book')).toBe(false);
    });

    test.each(['Book', 'Book Plus'])('queued actions never retarget a new installation of %s', async (title) => {
        const value = controller();
        const mutate = vi.fn();
        const showError = vi.fn();
        Object.assign(value, {
            _dictionaryTaskQueue: [],
            _dictionaryEntries: [],
            _checkingUpdates: true,
            _dictionaries: [{title: 'Book', storageGenerationId: 'original'}],
            _showMutationError: showError,
            _updateDictionary: mutate,
            _deleteDictionary: mutate,
            _reimportDictionaryFromFiles: mutate,
        });
        for (const type of /** @type {const} */ (['update', 'delete', 'replaceFromFiles'])) {
            Reflect.set(value, '_checkingUpdates', true);
            value._enqueueTask({type, dictionaryTitle: 'Book', expectedGenerationId: 'original', files: [], downloadUrl: 'old'});
            Reflect.set(value, '_dictionaries', [{title, storageGenerationId: 'new'}]);
            Reflect.set(value, '_checkingUpdates', false);
            await value._runTaskQueue();
        }
        expect(mutate).not.toHaveBeenCalled();
        expect(showError).toHaveBeenCalledTimes(3);
        expect(value.isDictionaryInTaskQueue('Book')).toBe(false);
    });

    test('a stale pending delete cannot swallow a valid update for a different generation', async () => {
        const value = controller();
        const update = vi.fn();
        Object.assign(value, {
            _dictionaryTaskQueue: [],
            _dictionaryEntries: [],
            _checkingUpdates: true,
            _dictionaries: [{title: 'Book', storageGenerationId: 'new'}],
            _showMutationError: vi.fn(),
            _updateDictionary: update,
        });
        value._enqueueTask({type: 'delete', dictionaryTitle: 'Book', expectedGenerationId: 'old'});
        value._enqueueTask({type: 'update', dictionaryTitle: 'Book', expectedGenerationId: 'new', downloadUrl: 'latest'});
        Reflect.set(value, '_checkingUpdates', false);
        await value._runTaskQueue();
        expect(update).toHaveBeenCalledExactlyOnceWith('Book', 'latest');
    });

    test('runs a delete queued while the same dictionary update is active', async () => {
        const value = controller();
        /** @type {() => void} */
        let finishUpdate = () => {};
        /** @type {Promise<void>} */
        const gate = new Promise((resolve) => {
            finishUpdate = () => {
                resolve();
            };
        });
        const update = vi.fn(async () => { await gate; });
        const remove = vi.fn(async () => {});
        Reflect.set(value, '_dictionaryTaskQueue', [{type: 'update', dictionaryTitle: 'JMdict', downloadUrl: 'first'}]);
        Reflect.set(value, '_updateDictionary', update);
        Reflect.set(value, '_deleteDictionary', remove);

        const running = method('_runTaskQueue').call(value);
        method('_enqueueTask').call(value, {type: 'delete', dictionaryTitle: 'JMdict'});

        expect(update).toHaveBeenCalledOnce();
        expect(remove).not.toHaveBeenCalled();
        expect(value.isDictionaryInTaskQueue('JMdict')).toBe(true);
        finishUpdate();
        await running;

        expect(remove).toHaveBeenCalledExactlyOnceWith('JMdict', void 0);
        expect(value.isDictionaryInTaskQueue('JMdict')).toBe(false);
        expect(Reflect.get(value, '_isTaskQueueRunning')).toBe(false);
    });

    test('coalesces pending updates without replacing the update already in flight', async () => {
        const value = controller();
        /** @type {() => void} */
        let finishUpdate = () => {};
        /** @type {Promise<void>} */
        const gate = new Promise((resolve) => {
            finishUpdate = () => {
                resolve();
            };
        });
        const update = vi.fn(async () => { await gate; });
        Reflect.set(value, '_dictionaryTaskQueue', [{type: 'update', dictionaryTitle: 'JMdict', downloadUrl: 'first'}]);
        Reflect.set(value, '_updateDictionary', update);

        const running = method('_runTaskQueue').call(value);
        method('_enqueueTask').call(value, {type: 'update', dictionaryTitle: 'JMdict', downloadUrl: 'superseded'});
        method('_enqueueTask').call(value, {type: 'update', dictionaryTitle: 'JMdict', downloadUrl: 'latest'});
        finishUpdate();
        await running;

        expect(update.mock.calls).toEqual([['JMdict', 'first'], ['JMdict', 'latest']]);
        expect(Reflect.get(value, '_dictionaryTaskQueue')).toEqual([]);
    });

    test('restores the update action after a failed task leaves the queue', async () => {
        const value = controller();
        let updateActionVisible = false;
        Reflect.set(value, '_dictionaryTaskQueue', [{type: 'update', dictionaryTitle: 'JMdict', downloadUrl: 'first'}]);
        Reflect.set(value, '_updateDictionary', vi.fn().mockRejectedValue(new Error('download failed')));
        Reflect.set(value, '_showMutationError', vi.fn());
        Reflect.set(value, '_dictionaryEntries', [{
            dictionaryTitle: 'JMdict',
            showUpdatesAvailableButton() {
                if (!value.isDictionaryInTaskQueue('JMdict')) { updateActionVisible = true; }
            },
        }]);

        await method('_runTaskQueue').call(value);

        expect(Reflect.get(value, '_dictionaryTaskQueue')).toEqual([]);
        expect(updateActionVisible).toBe(true);
    });
});
