/*
 * Copyright (C) 2026 Manabitan authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import {afterEach, beforeAll, describe, expect, test, vi} from 'vitest';
import {Popup} from '../ext/js/app/popup.js';
import {OptionsUtil} from '../ext/js/data/options-util.js';
import {Display} from '../ext/js/display/display.js';
import {log} from '../ext/js/core/log.js';
import {chrome, fetch} from './mocks/common.js';

/** @type {import('settings').ProfileOptions} */
let defaults;
beforeAll(async () => {
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', fetch);
    try {
        const util = new OptionsUtil();
        await util.prepare();
        defaults = util.getDefault().profiles[0].options;
    } finally {
        vi.unstubAllGlobals();
    }
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

/**
 * @param {number} width
 * @returns {import('settings').ProfileOptions}
 */
function options(width) {
    const result = structuredClone(defaults);
    result.general.popupWidth = width;
    return result;
}

const a = {depth: 0, url: 'https://a.test'};
const b = {depth: 0, url: 'https://b.test'};

/**
 * @param {'popup'|'display'} kind
 * @returns {{owner: Popup|Display, optionsGet: import('vitest').Mock, optionsGetProfile: import('vitest').Mock, publish: import('vitest').Mock, invoke: import('vitest').Mock}}
 */
function createOwner(kind) {
    const owner = kind === 'popup' ? /** @type {Popup} */ (Object.create(Popup.prototype)) : /** @type {Display} */ (Object.create(Display.prototype));
    const optionsGet = vi.fn();
    const optionsGetProfile = vi.fn(async (/** @type {import('settings').OptionsContext} */ context) => ({options: await optionsGet(context), profileId: context.url === a.url ? 'profile-a' : 'profile-b'}));
    const publish = vi.fn();
    const invoke = vi.fn().mockResolvedValue(void 0);
    const fields = {
        _application: {api: {optionsGet, optionsGetProfile}},
        _options: null,
        _optionsProfileId: null,
        _optionsContext: null,
        _publicationGeneration: 0,
        _cancelPendingPublication: null,
        _optionsContextRequest: null,
        _frameConnected: true,
        _themeController: {updateTheme: publish},
        _invokeSafe: invoke,
        _dictionaryCssMediaResolver: {prune: vi.fn()},
        _updateHotkeys: vi.fn(),
        _updateDocumentOptions: publish,
        _setTheme: vi.fn(),
        _setStickyHeader: vi.fn(),
        _hotkeyHelpController: {setOptions: vi.fn(), setupNode: vi.fn()},
        _displayGenerator: {updateHotkeys: vi.fn(), updateLanguage: vi.fn()},
        _elementOverflowController: {setOptions: vi.fn()},
        _queryParser: {text: '', setOptions: vi.fn()},
        _updateNestedFrontend: vi.fn().mockResolvedValue(void 0),
        _updateContentTextScanner: vi.fn(),
        trigger: vi.fn(),
    };
    for (const [key, value] of Object.entries(fields)) { Reflect.set(owner, key, value); }
    vi.stubGlobal('document', {documentElement: {}});
    return {owner, optionsGet, optionsGetProfile, publish, invoke};
}

/**
 * @param {Popup|Display} owner
 * @returns {number|undefined}
 */
function appliedWidth(owner) {
    return owner instanceof Popup ? owner._initialWidth : owner._options?.general.popupWidth;
}

describe('display options-message navigation ownership', () => {
    test('the Anki connection identity is applied with its options snapshot', async () => {
        const {owner, optionsGetProfile} = createOwner('display');
        if (!(owner instanceof Display)) { throw new Error('Expected display'); }
        const older = Promise.withResolvers();
        optionsGetProfile.mockReturnValueOnce(older.promise).mockResolvedValueOnce({profileId: 'profile-b', options: options(700), ankiConnectionIdentity: 'connection-b'});
        const first = owner.setOptionsContext(a);
        await owner.setOptionsContext(b);
        older.resolve({profileId: 'profile-a', options: options(300), ankiConnectionIdentity: 'connection-a'});
        await first;

        expect(appliedWidth(owner)).toBe(700);
        expect(owner.getAnkiConnectionIdentity()).toBe('connection-b');
    });

    test('read-only options rendering accepts a legacy response without a connection identity', async () => {
        const {owner, optionsGet} = createOwner('display');
        if (!(owner instanceof Display)) { throw new Error('Expected display'); }
        optionsGet.mockResolvedValueOnce(options(300));
        await owner.setOptionsContext(a);
        expect(appliedWidth(owner)).toBe(300);
        expect(owner.getAnkiConnectionIdentity()).toBe(null);
    });

    test.each([false, true])('only the newest options message can refresh content (same context=%s)', async (sameContext) => {
        const {owner, optionsGet} = createOwner('display');
        if (!(owner instanceof Display)) { throw new Error('Expected display'); }
        const refresh = vi.spyOn(owner, 'searchLast').mockImplementation(() => {});
        const pending = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(options(700));
        const older = owner._onMessageSetOptionsContext({optionsContext: a});
        await owner._onMessageSetOptionsContext({optionsContext: sameContext ? {...a} : b});
        pending.resolve(options(300));
        await older;
        expect(appliedWidth(owner)).toBe(700);
        expect(refresh).toHaveBeenCalledExactlyOnceWith(true);
    });

    test.each([false, true])('an options message only refreshes the content it started with (changed=%s)', async (changed) => {
        const {owner, optionsGet} = createOwner('display');
        if (!(owner instanceof Display)) { throw new Error('Expected display'); }
        const refresh = vi.spyOn(owner, 'searchLast').mockImplementation(() => {});
        const pending = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValueOnce(pending.promise);
        owner._setContentToken = {};
        const operation = owner._onMessageSetOptionsContext({optionsContext: a});
        if (changed) { owner._setContentToken = {}; }
        pending.resolve(options(500));
        await operation;
        expect(appliedWidth(owner)).toBe(500);
        if (changed) {
            expect(refresh).not.toHaveBeenCalled();
        } else {
            expect(refresh).toHaveBeenCalledExactlyOnceWith(true);
        }
    });

    test('a superseded message cannot refresh after the replacement options load failed', async () => {
        const {owner, optionsGet} = createOwner('display');
        if (!(owner instanceof Display)) { throw new Error('Expected display'); }
        const refresh = vi.spyOn(owner, 'searchLast').mockImplementation(() => {});
        const pending = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('Options unavailable'));
        const older = owner._onMessageSetOptionsContext({optionsContext: a});
        await expect(owner._onMessageSetOptionsContext({optionsContext: b})).rejects.toThrow('Options unavailable');
        pending.resolve(options(300));
        await older;
        expect(refresh).not.toHaveBeenCalled();
        optionsGet.mockResolvedValueOnce(options(700));
        await owner._onMessageSetOptionsContext({optionsContext: b});
        expect(refresh).toHaveBeenCalledExactlyOnceWith(true);
    });
});

describe.each(['popup', 'display'])('%s options publication', (kind) => {
    const ownerKind = /** @type {'popup'|'display'} */ (kind);

    test('a late response cannot overwrite the newest profile or notify its display', async () => {
        const {owner, optionsGet, publish, invoke} = createOwner(ownerKind);
        const older = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValueOnce(older.promise).mockResolvedValueOnce(options(700));
        const first = owner.setOptionsContext(a);
        await owner.setOptionsContext(b);
        older.resolve(options(300));
        await first;
        expect(appliedWidth(owner)).toBe(700);
        expect(publish).toHaveBeenCalledTimes(1);
        if (owner instanceof Popup) { expect(invoke).toHaveBeenCalledExactlyOnceWith('displaySetOptionsContext', {optionsContext: b}); }
    });

    test('same-context consumers wait for the pending load rather than treating it as applied', async () => {
        const {owner, optionsGet} = createOwner(ownerKind);
        const pending = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValue(pending.promise);
        const first = owner.setOptionsContext(a);
        let consumed = false;
        const consumer = owner._setOptionsContextIfDifferent({...a}).then(() => { consumed = true; });
        await Promise.resolve();
        const consumedBeforeLoad = consumed;
        pending.resolve(options(500));
        await Promise.all([first, consumer]);
        expect(consumedBeforeLoad).toBe(false);
        expect(optionsGet).toHaveBeenCalledTimes(1);
        expect(appliedWidth(owner)).toBe(500);
    });

    test('a failed load is retryable through the same-context path', async () => {
        const {owner, optionsGet} = createOwner(ownerKind);
        const error = new Error('Temporary options failure');
        optionsGet.mockRejectedValueOnce(error).mockResolvedValueOnce(options(600));
        await expect(owner.setOptionsContext(a)).rejects.toBe(error);
        await owner._setOptionsContextIfDifferent({...a});
        expect(optionsGet).toHaveBeenCalledTimes(2);
        expect(appliedWidth(owner)).toBe(600);
    });

    test('explicit same-context refresh still reloads changed settings', async () => {
        const {owner, optionsGet} = createOwner(ownerKind);
        optionsGet.mockResolvedValueOnce(options(300)).mockResolvedValueOnce(options(700));
        await owner.setOptionsContext(a);
        await owner.setOptionsContext({...a});
        await owner._setOptionsContextIfDifferent({...a});
        expect(optionsGet).toHaveBeenCalledTimes(2);
        expect(appliedWidth(owner)).toBe(700);
    });

    test('a failed refresh cannot reuse an older successful load for that context', async () => {
        const {owner, optionsGet} = createOwner(ownerKind);
        const error = new Error('Refresh failed');
        optionsGet.mockResolvedValueOnce(options(300)).mockRejectedValueOnce(error).mockResolvedValueOnce(options(700));
        await owner.setOptionsContext(a);
        await expect(owner.setOptionsContext({...a})).rejects.toBe(error);
        await owner._setOptionsContextIfDifferent({...a});
        expect(optionsGet).toHaveBeenCalledTimes(3);
        expect(appliedWidth(owner)).toBe(700);
    });

    test('same-context explicit refreshes have independent publication ownership', async () => {
        const {owner, optionsGet, publish} = createOwner(ownerKind);
        const older = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValueOnce(older.promise).mockResolvedValueOnce(options(700));
        const first = owner.setOptionsContext(a);
        await owner.setOptionsContext({...a});
        older.resolve(options(300));
        await first;
        expect(appliedWidth(owner)).toBe(700);
        expect(publish).toHaveBeenCalledTimes(1);
    });

    test('returning to an applied context supersedes another pending context', async () => {
        const {owner, optionsGet} = createOwner(ownerKind);
        const pending = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockResolvedValueOnce(options(300)).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(options(500));
        await owner.setOptionsContext(a);
        const second = owner.setOptionsContext(b);
        await owner._setOptionsContextIfDifferent({...a});
        pending.resolve(options(700));
        await second;
        expect(appliedWidth(owner)).toBe(500);
        expect(owner._optionsContext).toStrictEqual(a);
    });

    test('an obsolete failure cannot evict the successfully loaded newer context', async () => {
        const {owner, optionsGet} = createOwner(ownerKind);
        const older = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValueOnce(older.promise).mockResolvedValueOnce(options(700));
        const failure = expect(owner.setOptionsContext(a)).rejects.toThrow('Obsolete failure');
        await owner.setOptionsContext(b);
        older.reject(new Error('Obsolete failure'));
        await failure;
        await owner._setOptionsContextIfDifferent({...b});
        expect(optionsGet).toHaveBeenCalledTimes(2);
        expect(appliedWidth(owner)).toBe(700);
    });
});

describe.each(['popup', 'display'])('%s superseding options waiters', (kind) => {
    const ownerKind = /** @type {'popup'|'display'} */ (kind);
    test.each([false, true])('a replacement failure remains visible when it settles before the old request (old failure=%s)', async (oldFailure) => {
        const {owner, optionsGet} = createOwner(ownerKind);
        const older = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        const newer = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise).mockResolvedValueOnce(options(700));
        const first = owner.setOptionsContext(a).catch(() => {});
        const consumer = owner._setOptionsContextIfDifferent({...a});
        const observedConsumer = consumer.catch(() => {});
        const second = owner.setOptionsContext({...a}).catch(() => {});
        const error = new Error('Newest request failed first');
        newer.reject(error);
        await second;
        if (oldFailure) {
            older.reject(new Error('Retired request failed later'));
        } else {
            older.resolve(options(300));
        }
        await Promise.all([first, observedConsumer]);
        await expect(consumer).rejects.toBe(error);
        await owner._setOptionsContextIfDifferent({...a});
        expect(appliedWidth(owner)).toBe(700);
        expect(optionsGet).toHaveBeenCalledTimes(3);
    });

    test.each([false, true])('consumers follow a superseding refresh (old failure=%s)', async (oldFailure) => {
        const {owner, optionsGet} = createOwner(ownerKind);
        const older = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        const newer = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockResolvedValueOnce(options(200)).mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
        await owner.setOptionsContext(a);
        const first = owner.setOptionsContext(a).catch(() => {});
        let consumed = false;
        const consumer = owner._setOptionsContextIfDifferent({...a}).then(() => { consumed = true; });
        const observedConsumer = consumer.catch(() => {});
        const second = owner.setOptionsContext({...a});
        if (oldFailure) {
            older.reject(new Error('Old load failed'));
        } else {
            older.resolve(options(300));
        }
        await first;
        await Promise.resolve();
        const consumedBeforeNewerLoad = consumed;
        newer.resolve(options(700));
        await Promise.all([second, observedConsumer]);
        expect(consumedBeforeNewerLoad).toBe(false);
        await expect(consumer).resolves.toBeUndefined();
        expect(appliedWidth(owner)).toBe(700);
        expect(optionsGet).toHaveBeenCalledTimes(3);
    });

    test('consumers receive the failure of the superseding refresh', async () => {
        const {owner, optionsGet} = createOwner(ownerKind);
        const older = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        const newer = /** @type {PromiseWithResolvers<import('settings').ProfileOptions>} */ (Promise.withResolvers());
        optionsGet.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise).mockResolvedValueOnce(options(700));
        const first = owner.setOptionsContext(a);
        const error = new Error('New refresh failed');
        const consumer = owner._setOptionsContextIfDifferent({...a});
        const observedConsumer = consumer.catch(() => {});
        const second = owner.setOptionsContext({...a}).catch(() => {});
        older.resolve(options(300));
        await first;
        newer.reject(error);
        await Promise.all([observedConsumer, second]);
        await expect(consumer).rejects.toBe(error);
        await owner._setOptionsContextIfDifferent({...a});
        expect(appliedWidth(owner)).toBe(700);
    });
});

test('nested scanner waits for setup before applying the latest disabled state', async () => {
    const display = /** @type {Display} */ (Object.create(Display.prototype));
    const pending = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
    const disabled = vi.fn();
    const frontend = {setDisabledOverride: disabled};
    const setup = vi.fn().mockImplementation(async () => {
        Reflect.set(display, '_frontend', frontend);
        await pending.promise;
    });
    for (const [key, value] of Object.entries({
        _application: {tabId: 1, frameId: 1},
        _pageType: 'search',
        _childrenSupported: true,
        _frontend: null,
        _frontendSetupPromise: null,
        _nestedFrontendUpdateToken: null,
        _setupNestedFrontend: setup,
    })) { Reflect.set(display, key, value); }
    const enabled = options(300);
    enabled.scanning.enableOnSearchPage = true;
    const stopped = options(300);
    stopped.scanning.enableOnSearchPage = false;
    const first = display._updateNestedFrontend(enabled);
    const second = display._updateNestedFrontend(stopped);
    const callsBeforeReady = disabled.mock.calls.length;
    pending.resolve();
    await Promise.all([first, second]);
    expect(callsBeforeReady).toBe(0);
    expect(disabled).toHaveBeenCalledExactlyOnceWith(true);
    expect(setup).toHaveBeenCalledTimes(1);
});

test('popup theme failure belongs to the load and does not poison same-context retry', async () => {
    const {owner, optionsGet} = createOwner('popup');
    const error = new Error('Theme unavailable');
    optionsGet.mockResolvedValue(options(500));
    const updateTheme = vi.spyOn(/** @type {Popup} */ (owner), 'updateTheme').mockRejectedValueOnce(error).mockResolvedValue(void 0);
    // Observe detached work on the unfixed baseline without masking its load result.
    const load = owner.setOptionsContext(a);
    await Promise.resolve();
    for (const {value} of updateTheme.mock.results) { void value.catch(() => {}); }
    await expect(load).rejects.toBe(error);
    await owner._setOptionsContextIfDifferent({...a});
    expect(optionsGet).toHaveBeenCalledTimes(2);
});

test('nested scanner failure is reported without rejecting the successful options load', async () => {
    const {owner, optionsGet} = createOwner('display');
    const error = new Error('Nested scanner failed');
    const report = vi.spyOn(log, 'error').mockImplementation(() => {});
    const pending = Promise.reject(error);
    void pending.catch(() => {});
    Reflect.set(owner, '_updateNestedFrontend', vi.fn().mockReturnValue(pending));
    optionsGet.mockResolvedValue(options(700));
    await owner.setOptionsContext(a);
    expect(report).toHaveBeenCalledExactlyOnceWith(error);
    expect(appliedWidth(owner)).toBe(700);
    expect(owner.trigger).toHaveBeenCalledExactlyOnceWith('optionsUpdated', {options: options(700)});
});


test('late options cannot replace the newer display profile identity', async () => {
    const {owner, optionsGetProfile} = createOwner('display');
    if (!(owner instanceof Display)) { throw new Error('Expected display'); }
    const older = /** @type {PromiseWithResolvers<import('api').ApiReturn<'optionsGetProfile'>>} */ (Promise.withResolvers());
    optionsGetProfile.mockReturnValueOnce(older.promise).mockResolvedValueOnce({profileId: 'new-profile', options: options(700)});
    const first = owner.setOptionsContext(a);
    await owner.setOptionsContext(b);
    older.resolve({profileId: 'old-profile', options: options(300)});
    await first;
    expect(owner.getOptionsProfileId()).toBe('new-profile');
    expect(appliedWidth(owner)).toBe(700);
});

test('missing options profile identity cannot replace the applied display snapshot', async () => {
    const {owner, optionsGetProfile} = createOwner('display');
    if (!(owner instanceof Display)) { throw new Error('Expected display'); }
    optionsGetProfile.mockResolvedValueOnce({profileId: 'valid-profile', options: options(500)}).mockResolvedValueOnce({profileId: '', options: options(700)});
    await owner.setOptionsContext(a);
    await expect(owner.setOptionsContext(b)).rejects.toThrow('Search profile identity is unavailable');
    expect(owner.getOptionsProfileId()).toBe('valid-profile');
    expect(appliedWidth(owner)).toBe(500);
});
