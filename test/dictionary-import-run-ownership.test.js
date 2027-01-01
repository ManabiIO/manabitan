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
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import {afterEach, expect, test, vi} from 'vitest';
import {DictionaryImportController, ImportProgressTracker} from '../ext/js/pages/settings/dictionary-import-controller.js';
import {Mdx} from '../ext/js/comm/mdx.js';
import {deferPromise} from '../ext/js/core/utilities.js';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(globalThis, '__manabitanImportStepTimingHistory');
});

/**
 * @returns {import('core').DeferredPromiseDetails<void>}
 */
function barrier() {
    return deferPromise();
}

function setup() {
    vi.stubGlobal('document', {querySelectorAll: vi.fn(() => [])});
    vi.stubGlobal('chrome', {runtime: {getManifest: () => ({version: '1.0.0'})}});
    const controller = /** @type {DictionaryImportController} */ (Object.create(DictionaryImportController.prototype));
    const mode = vi.fn().mockResolvedValue(void 0);
    const getSettings = vi.fn().mockResolvedValue([{result: true}]);
    const importZip = vi.fn().mockResolvedValue({errors: [], importedTitle: 'Test'});
    const showErrors = vi.fn();
    const changed = vi.fn();
    const completion = vi.fn();
    Reflect.set(controller, '_modifying', false);
    Reflect.set(controller, '_activeImportRunGeneration', 0);
    Reflect.set(controller, '_activeMdx', null);
    Reflect.set(controller, '_statusFooter', null);
    Reflect.set(controller, '_settingsController', {application: {api: {setDictionaryImportMode: mode}}, getGlobalSettings: getSettings});
    Reflect.set(controller, '_preventPageExit', vi.fn(() => ({end: vi.fn()})));
    Reflect.set(controller, '_getUseImportSession', vi.fn(() => false));
    Reflect.set(controller, '_getImportPerformanceFlags', vi.fn(() => ({})));
    Reflect.set(controller, '_hideErrors', vi.fn());
    Reflect.set(controller, '_showErrors', showErrors);
    Reflect.set(controller, '_triggerStorageChanged', changed);
    Reflect.set(controller, '_signalImportSessionCompletion', completion);
    Reflect.set(controller, '_importDictionaryFromZip', importZip);
    Reflect.set(controller, '_setRecommendedError', vi.fn());
    Reflect.set(controller, '_errorToString', vi.fn(() => 'injected timeout'));
    Reflect.set(controller, '_updateRecommendedImportDebugState', vi.fn());
    return {controller, mode, getSettings, importZip, showErrors, changed, completion};
}

/**
 * @param {DictionaryImportController} controller
 */
function recover(controller) {
    controller._forceRecoverHungImportSession(new Error('injected timeout'), 'test import');
}

/**
 * @param {number} [count]
 * @yields {File}
 * @returns {AsyncGenerator<File, void, void>}
 */
async function *files(count = 1) {
    for (let i = 0; i < count; ++i) {
        yield new File(['test'], `dictionary-${i}.zip`);
    }
}

test.each(['mode', 'settings', 'source'])('recovered imports do not dispatch work after a delayed %s completes', async (phase) => {
    const {controller, mode, getSettings, importZip, completion} = setup();
    const entered = barrier();
    const resume = barrier();
    let sources = files();
    if (phase === 'mode' || phase === 'settings') {
        const operation = phase === 'mode' ? mode : getSettings;
        operation.mockImplementationOnce(async () => {
            entered.resolve();
            await resume.promise;
            return phase === 'mode' ? undefined : [{result: true}];
        });
    } else {
        sources = (async function *delayedSource() {
            entered.resolve();
            await resume.promise;
            yield new File(['test'], 'dictionary.zip');
        })();
    }
    const pending = controller._importDictionaries(sources, null, null, new ImportProgressTracker([{label: 'Import'}], 1));
    await entered.promise;
    recover(controller);
    resume.resolve();

    await pending;
    expect(importZip).not.toHaveBeenCalled();
    expect(completion).toHaveBeenCalledWith(expect.objectContaining({importRunCurrent: false}));
});

test.each([true, false])('reads only the global prefix-wildcard setting and forwards %s', async (prefixWildcardsSupported) => {
    const {controller, getSettings, importZip} = setup();
    getSettings.mockResolvedValue([{result: prefixWildcardsSupported}]);

    await controller._importDictionaries(files(), null, null, new ImportProgressTracker([{label: 'Import'}], 1));

    expect(getSettings).toHaveBeenCalledExactlyOnceWith([
        {path: 'global.database.prefixWildcardsSupported'},
    ]);
    expect(importZip.mock.calls[0][2]).toMatchObject({prefixWildcardsSupported});
});

test.each([
    {name: 'reported target error', result: [{error: {name: 'Error', message: 'Invalid path'}}]},
    {name: 'empty target response', result: []},
    {name: 'missing target value', result: [{result: undefined}]},
    {name: 'non-boolean target value', result: [{result: 'true'}]},
])('does not import when the global prefix-wildcard setting is unavailable ($name)', async ({result: settingsResult}) => {
    const {controller, getSettings, importZip, showErrors} = setup();
    getSettings.mockResolvedValue(settingsResult);

    await controller._importDictionaries(files(), null, null, new ImportProgressTracker([{label: 'Import'}], 1));

    expect(getSettings).toHaveBeenCalledExactlyOnceWith([
        {path: 'global.database.prefixWildcardsSupported'},
    ]);
    expect(importZip).not.toHaveBeenCalled();
    expect(showErrors).toHaveBeenCalledWith(expect.arrayContaining([expect.any(Error)]));
});

test('recovered imports do not start a later file when an older worker request settles', async () => {
    const {controller, importZip} = setup();
    const entered = barrier();
    const resume = barrier();
    importZip.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return {errors: [], importedTitle: null};
    });
    const pending = controller._importDictionaries(files(2), null, null, new ImportProgressTracker([{label: 'Import'}], 2));
    await entered.promise;
    recover(controller);
    resume.resolve();

    await pending;
    expect(importZip).toHaveBeenCalledOnce();
});

test.each([true, false])('a failed MDX conversion reports the source and continues to the next ZIP (session reuse %s)', async (useImportSession) => {
    const {controller, mode, importZip, showErrors, completion} = setup();
    const failure = new Error('Truncated input');
    vi.spyOn(Mdx.prototype, 'convertDictionary').mockRejectedValueOnce(failure);
    const done = vi.fn();
    const next = new File(['zip'], 'Next.zip');
    await controller.importFiles([new File(['x'], 'Broken.mdx'), next], null, done, {useImportSession});

    expect(importZip).toHaveBeenCalledOnce();
    expect(importZip.mock.calls[0][0]).toBe(next);
    expect(importZip.mock.calls[0].slice(3, 5)).toEqual([useImportSession, useImportSession]);
    const errors = [expect.objectContaining({message: expect.stringMatching(/Broken\.mdx.*Truncated input/u), cause: failure})];
    expect(showErrors).toHaveBeenCalledExactlyOnceWith(errors);
    expect(done).toHaveBeenCalledExactlyOnceWith({ok: false, errors, importedTitles: ['Test']});
    expect(completion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({importRunCurrent: true, errorCount: 1, importedTitles: ['Test']}));
    const owner = mode.mock.calls[0][1];
    expect(mode.mock.calls).toEqual([[true, owner], [false, owner, true], [false, owner]]);
    expect(controller._activeMdx).toBeNull();
    expect(controller._activeImportOwnerId).toBeUndefined();
    expect(controller._modifying).toBe(false);
});

test('an obsolete MDX rejection cannot continue the batch or replace the current error', async () => {
    const {controller, importZip, showErrors, completion} = setup();
    const entered = barrier();
    const resume = barrier();
    vi.spyOn(Mdx.prototype, 'convertDictionary').mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        throw new Error('Late conversion failure');
    });
    const done = vi.fn();
    const pending = controller.importFiles([new File(['x'], 'Old.mdx'), new File(['zip'], 'Next.zip')], null, done);
    await entered.promise;
    recover(controller);
    showErrors.mockClear();
    resume.resolve();
    await pending;

    expect(importZip).not.toHaveBeenCalled();
    expect(showErrors).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(completion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({importRunCurrent: false}));
});

test('import remains mutation-owned until backend mode exit settles', async () => {
    const {controller, mode} = setup();
    const entered = barrier();
    const resume = barrier();
    mode.mockImplementation(async (active) => {
        if (active) { return; }
        entered.resolve();
        await resume.promise;
    });
    const pending = controller._importDictionaries(files(), null, null, new ImportProgressTracker([{label: 'Import'}], 1));
    await entered.promise;
    const modifyingBeforeExit = Reflect.get(controller, '_modifying');
    resume.resolve();
    await pending;

    expect(modifyingBeforeExit).toBe(true);
    expect(Reflect.get(controller, '_modifying')).toBe(false);
});

test('obsolete mode-exit completion does not publish callbacks or UI state to a newer run', async () => {
    const {controller, mode, showErrors, changed} = setup();
    const entered = barrier();
    const resume = barrier();
    mode.mockImplementationOnce(async () => {});
    mode.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
    });
    const done = vi.fn();
    const pending = controller._importDictionaries(files(), null, done, new ImportProgressTracker([{label: 'Import'}], 1));
    await entered.promise;
    recover(controller);
    // A new run now owns the page. Its progress history must not be replaced.
    Reflect.set(controller, '_activeImportRunGeneration', 3);
    Reflect.set(controller, '_modifying', true);
    const currentHistory = [{owner: 'new run'}];
    Reflect.set(globalThis, '__manabitanImportStepTimingHistory', currentHistory);
    showErrors.mockClear();
    changed.mockClear();
    resume.resolve();
    await pending;

    expect(done).not.toHaveBeenCalled();
    expect(showErrors).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(Reflect.get(controller, '_modifying')).toBe(true);
    expect(Reflect.get(globalThis, '__manabitanImportStepTimingHistory')).toBe(currentHistory);
});

test.each([
    ['empty selection', [], /select/i],
    ['unmatched resource', ['book.mdd'], /without a matching MDX/u],
    ['two sources', ['one.zip', 'two.zip'], /one dictionary/u],
    ['mixed valid and invalid', ['one.zip', 'orphan.mdd'], /without a matching MDX/u],
])('replacement refuses %s before entering import mode', async (_label, names, reason) => {
    const {controller, mode, importZip} = setup();
    const done = vi.fn();
    await controller.importFiles(names.map((name) => new File(['x'], name)), {}, done, {replacementDictionaryTitle: 'Old'});
    expect(mode).not.toHaveBeenCalled();
    expect(importZip).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledExactlyOnceWith({ok: false, errors: [expect.any(Error)], importedTitles: []});
    expect(done.mock.calls[0][0].errors[0].message).toMatch(reason);
});

test('a failed replacement returns formatted troubleshooting advice and the original error to its queue', async () => {
    const {controller, importZip, showErrors} = setup();
    const failure = new Error('Storage full');
    const done = vi.fn();
    importZip.mockResolvedValueOnce({errors: [failure], importedTitle: null});
    Reflect.set(controller, '_errorToString', () => 'Free up space and try again.');
    await controller.importFiles([new File(['x'], 'one.zip')], {}, done, {replacementDictionaryTitle: 'Old'});
    expect(done).toHaveBeenCalledExactlyOnceWith({ok: false, errors: [failure], errorMessages: ['Free up space and try again.'], importedTitles: []});
    expect(done.mock.calls[0][0].errors[0]).toBe(failure);
    expect(showErrors).not.toHaveBeenCalled();
});

test('a replacement honors its explicit standalone import setting', async () => {
    const {controller, importZip} = setup();
    Reflect.set(controller, '_getUseImportSession', () => true);
    const done = vi.fn();
    await controller.importFiles([new File(['x'], 'one.zip')], {}, done, {replacementDictionaryTitle: 'Old', useImportSession: false});
    expect(importZip.mock.calls[0].slice(3, 5)).toEqual([false, false]);
    expect(done).toHaveBeenCalledExactlyOnceWith({ok: true, errors: [], importedTitles: ['Test']});
});

function delayedDrop() {
    const {controller, mode, importZip, showErrors} = setup();
    const entered = barrier();
    const resume = barrier();
    const mdx = new File(['definition'], 'Book.mdx');
    const mdd = new File(['illustration'], 'Book.mdd');
    const importMdx = vi.fn().mockResolvedValue({errors: [], importedTitle: 'Book'});
    const button = {disabled: false};
    const info = {textContent: 'Reading folder'};
    const notes = {textContent: 'Old conversion notes', hidden: false};
    vi.stubGlobal('document', {querySelectorAll: (/** @type {string} */ selector) => {
        if (selector === '.mdict-import-warnings') { return [notes]; }
        if (selector === '.dictionary-database-mutating-input') { return [button]; }
        return selector.endsWith(' .progress-info') ? [info] : [];
    }});
    Object.assign(controller, {
        _importModal: {setVisible: vi.fn()},
        _importFileDrop: {classList: {remove: vi.fn()}},
        _importDictionaryFromMdx: importMdx,
    });
    const items = [mdx, mdd].map((file) => ({
        webkitGetAsEntry: () => ({
            isFile: true,
            name: file.name,
            fullPath: '/set/' + file.name,
            file: (/** @type {(value: File) => void} */ resolve) => {
                entered.resolve();
                void resume.promise.then(() => resolve(file));
            },
        }),
    }));
    const drop = controller._onFileDrop(/** @type {DragEvent} */ (/** @type {unknown} */ ({preventDefault: vi.fn(), dataTransfer: {items}})));
    return {controller, mode, showErrors, importZip, importMdx, mdx, mdd, button, info, notes, drop, entered, resume};
}

test('a pending folder read reserves the import action and hands off one complete MDX group', async () => {
    const {controller, importZip, importMdx, mdx, mdd, button, info, drop, entered, resume} = delayedDrop();
    await entered.promise;
    const done = vi.fn();
    const locked = button.disabled;
    await controller.importFiles([new File(['other'], 'Other.zip')], null, done);
    await controller.importFilesFromURLs('https://example.org/other.zip', null, done);
    const label = info.textContent;
    resume.resolve();
    await drop;
    await vi.waitFor(() => expect(controller._modifying).toBe(false));
    expect(locked).toBe(true);
    expect(label).toBe('Reading folder');
    expect(done).toHaveBeenCalledTimes(2);
    for (const [result] of done.mock.calls) { expect(result.errors[0].message).toMatch(/in progress/u); }
    expect(importZip).not.toHaveBeenCalled();
    expect(importMdx).toHaveBeenCalledOnce();
    expect(importMdx.mock.calls[0][0]).toMatchObject({mdxFile: mdx, mddFiles: [mdd]});
    expect(button.disabled).toBe(false);
});

test('a cached page discards a delayed drop without releasing a subsequent import', async () => {
    const {controller, mode, importMdx, drop, entered, resume} = delayedDrop();
    await entered.promise;
    controller._onPageHide(/** @type {PageTransitionEvent} */ ({persisted: true}));
    expect(controller._modifying).toBe(false);
    expect(mode).not.toHaveBeenCalled();
    controller._setModifying(true);
    resume.resolve();
    await drop;
    expect(importMdx).not.toHaveBeenCalled();
    expect(controller._modifying).toBe(true);
});

test('a stalled file callback releases the import controls and cannot start a late import', async () => {
    vi.useFakeTimers();
    const {controller, mode, showErrors, notes, drop, entered, resume} = delayedDrop();
    try {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(180_000);
        expect(controller._modifying).toBe(false);
        expect(showErrors).toHaveBeenCalledWith([expect.objectContaining({message: expect.stringMatching(/timed out/iu)})]);
        expect(notes).toEqual({textContent: '', hidden: true});
    } finally {
        resume.resolve();
        await drop;
        vi.useRealTimers();
    }
    expect(mode).not.toHaveBeenCalled();
});

test('busy and empty URL requests settle without modifying the running import', async () => {
    const {controller, mode, showErrors} = setup();
    Reflect.set(controller, '_modifying', true);
    const done = vi.fn();
    await controller.importFiles([new File(['x'], 'dictionary.zip')], {}, done);
    await controller.importFilesFromURLs('   ', {}, done);
    expect(done).toHaveBeenCalledTimes(2);
    expect(done.mock.calls[0][0].errors[0].message).toMatch(/in progress/u);
    expect(done.mock.calls[1][0].errors[0].message).toMatch(/URL/u);
    expect(mode).not.toHaveBeenCalled();
    expect(showErrors).not.toHaveBeenCalled();
    expect(controller._modifying).toBe(true);
});

test('healthy imports complete all files and publish once', async () => {
    const {controller, mode, importZip, completion} = setup();
    const done = vi.fn();
    await controller._importDictionaries(files(2), null, done, new ImportProgressTracker([{label: 'Import'}], 2));

    expect(importZip).toHaveBeenCalledTimes(2);
    // Clean completion defers setDictionaryImportMode(false, ownerId) by 150ms.
    await vi.waitFor(() => {
        expect(mode.mock.calls.map(([active, , frontendPending]) => [active, frontendPending === true])).toEqual([
            [true, false],
            [false, true],
            [false, false],
        ]);
    });
    expect(mode.mock.calls.map(([, ownerId]) => ownerId)).toEqual([
        mode.mock.calls[0][1], mode.mock.calls[0][1], mode.mock.calls[0][1],
    ]);
    expect(mode.mock.calls[0][1]).toEqual(expect.any(String));
    expect(mode.mock.calls[1][1]).toBe(mode.mock.calls[0][1]);
    expect(Reflect.get(controller, '_activeImportOwnerId')).toBeUndefined();
    expect(done).toHaveBeenCalledWith({ok: true, errors: [], importedTitles: ['Test']});
    expect(completion).toHaveBeenCalledOnce();
    expect(completion).toHaveBeenCalledWith(expect.objectContaining({importRunCurrent: true}));
});

test('a slow completion callback keeps the optimization hold after the first lookup grace period', async () => {
    vi.useFakeTimers();
    const {controller, mode, changed, completion} = setup();
    const entered = barrier();
    const resume = barrier();
    const done = async () => {
        entered.resolve();
        await resume.promise;
    };
    const pending = controller._importDictionaries(files(), null, done, new ImportProgressTracker([{label: 'Import'}], 1));
    try {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(1000);
        expect(changed).toHaveBeenCalledOnce();
        expect(completion).not.toHaveBeenCalled();
        expect(mode).toHaveBeenCalledTimes(2);
        expect(mode).toHaveBeenLastCalledWith(false, mode.mock.calls[0][1], true);
        resume.resolve();
        await pending;
        expect(completion).toHaveBeenCalledOnce();
        expect(mode).toHaveBeenCalledTimes(3);
        expect(mode).toHaveBeenLastCalledWith(false, mode.mock.calls[0][1]);
    } finally {
        resume.resolve();
        await pending;
        vi.useRealTimers();
    }
});

test('finishing an import closes its suspended source generator', async () => {
    const {controller} = setup();
    const closed = vi.fn();
    const sources = (async function *ownedSource() {
        try {
            yield new File(['test'], 'dictionary.zip');
        } finally {
            closed();
        }
    })();
    await controller._importDictionaries(sources, null, null, new ImportProgressTracker([{label: 'Import'}], 1));
    const wasClosed = closed.mock.calls.length;
    // Clean up the pre-fix generator as well so the test leaves no resources.
    await sources.return();
    expect(wasClosed).toBe(1);
});

test('late progress from a recovered import cannot overwrite the current progress UI', async () => {
    const {controller, importZip} = setup();
    const info = {textContent: ''};
    vi.stubGlobal('document', {querySelectorAll: (/** @type {string} */ selector) => (selector.endsWith(' .progress-info') ? [info] : [])});
    const entered = barrier();
    const resume = barrier();
    importZip.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return {errors: [], importedTitle: null};
    });
    const oldTracker = new ImportProgressTracker([{label: 'Old start'}, {label: 'Old import'}, {label: 'Old finalization'}], 1);
    const pending = controller._importDictionaries(files(), null, null, oldTracker);
    await entered.promise;
    recover(controller);
    const currentTracker = new ImportProgressTracker([{label: 'New import'}], 1);
    const currentLabel = info.textContent;
    oldTracker.onProgress({nextStep: true, index: 1, count: 1});
    const observedLabel = info.textContent;
    resume.resolve();
    await pending;

    expect(observedLabel).toBe(currentLabel);
    expect(currentLabel).toContain(currentTracker.currentStep.label);
});


test('progress finalization failure still releases import ownership and reports the error', async () => {
    const {controller, mode, completion, showErrors} = setup();
    const end = vi.fn();
    Reflect.set(controller, '_preventPageExit', vi.fn(() => ({end})));
    const done = vi.fn();
    const failure = new Error('Progress renderer failed');
    const tracker = new ImportProgressTracker([{label: 'Import'}], 1);
    vi.spyOn(tracker, 'onImportComplete').mockImplementation(() => { throw failure; });

    await expect(controller._importDictionaries(files(), null, done, tracker)).resolves.toBeUndefined();

    expect(end).toHaveBeenCalledOnce();
    expect(mode.mock.calls.map(([active, , frontendPending]) => [active, frontendPending === true])).toEqual([
        [true, false],
        [false, true],
        [false, false],
    ]);
    expect(Reflect.get(controller, '_activeImportOwnerId')).toBeUndefined();
    expect(Reflect.get(controller, '_modifying')).toBe(false);
    expect(showErrors).toHaveBeenCalledWith([failure]);
    expect(done).toHaveBeenCalledWith({ok: false, errors: [failure], importedTitles: ['Test']});
    expect(completion).toHaveBeenCalledWith(expect.objectContaining({errorCount: 1, importRunCurrent: true}));
});


test('returning to a cached page cannot resume a batch after its owner departed', async () => {
    const {controller, importZip} = setup();
    const entered = barrier();
    const resume = barrier();
    importZip.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return {errors: [], importedTitle: 'Test'};
    });
    const pending = controller._importDictionaries(files(2), null, null, new ImportProgressTracker([{label: 'Import'}, {label: 'Import'}], 2));
    await entered.promise;
    controller._onPageHide(/** @type {PageTransitionEvent} */ (/** @type {unknown} */ ({persisted: true})));
    resume.resolve();
    await pending;
    expect(importZip).toHaveBeenCalledOnce();
    expect(Reflect.get(controller, '_modifying')).toBe(false);
    expect(Reflect.get(controller, '_activeImportOwnerId')).toBeUndefined();
});

test('a queued footer cleanup cannot hide the next active import', async () => {
    const {controller} = setup();
    const setTaskActive = vi.fn();
    Reflect.set(controller, '_statusFooter', {setTaskActive});
    const schedule = vi.fn();
    vi.stubGlobal('requestAnimationFrame', schedule);
    await controller._importDictionaries(files(), null, null, new ImportProgressTracker([{label: 'Import'}], 1));
    expect(schedule).toHaveBeenCalled();
    setTaskActive.mockClear();
    Reflect.set(controller, '_activeImportRunGeneration', 2);
    for (const [callback] of schedule.mock.calls) { callback(); }
    expect(setTaskActive).not.toHaveBeenCalled();
});
