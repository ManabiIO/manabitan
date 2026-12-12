/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import {afterEach, expect, vi} from 'vitest'
import {SearchDisplayController} from '../ext/js/display/search-display-controller.js'
import {createDomTest} from './fixtures/dom-test.js'

const test = createDomTest('ext/search.html')
afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
})

/**
 * Keep the real polling, Search copy handler, clipboard change validation,
 * and search publication. Only the clipboard and Display boundary are replaced.
 * @param {import('vitest').Mock<() => Promise<string>>} getText
 * @param {Document} document
 * @returns {{controller: SearchDisplayController, publish: import('vitest').Mock}}
 */
function setup(getText, document) {
    vi.useFakeTimers()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const publish = vi.fn().mockResolvedValue('completed')
    const display = /** @type {import('../ext/js/display/display.js').Display} */ (/** @type {unknown} */ ({
        application: {api: {clipboardGet: getText, isTextLookupWorthy: async () => true}, tabId: 1, frameId: 0, webExtension: {unloaded: false}},
        getOptions: () => ({general: {language: 'ja'}, clipboard: {autoSearchContent: true, maximumSearchLength: 1000}}),
        depth: 0,
        setContent: publish,
    }))
    const controller = new SearchDisplayController(
        display,
        /** @type {import('../ext/js/display/display-audio.js').DisplayAudio} */ (/** @type {unknown} */ ({})),
        /** @type {import('../ext/js/display/search-persistent-state-controller.js').SearchPersistentStateController} */ (/** @type {unknown} */ ({})),
    )
    controller._clipboardMonitorEnabled = true
    controller._queryInput.value = '元の検索'
    controller._clipboardMonitor.on('change', controller._onClipboardMonitorChange.bind(controller))
    return {controller, publish}
}

test('local copies never read the clipboard when monitoring is disabled or forbidden by the mode', ({window}) => {
    const getText = vi.fn(async () => 'private')
    const {controller} = setup(getText, window.document)
    controller._clipboardMonitorEnabled = false
    controller._onCopy()
    controller._clipboardMonitorEnabled = true
    controller.setMode('action-popup')
    controller._onCopy()
    expect(getText).not.toHaveBeenCalled()
})

test('overlapping local copies cannot race each other or the next polling tick', async ({window}) => {
    const first = /** @type {PromiseWithResolvers<string>} */ (Promise.withResolvers())
    const second = /** @type {PromiseWithResolvers<string>} */ (Promise.withResolvers())
    let clipboard = 'initial'
    const getText = vi.fn(async () => clipboard)
    const {controller, publish} = setup(getText, window.document)
    const monitor = controller._clipboardMonitor
    try {
        monitor.start()
        await vi.advanceTimersByTimeAsync(0)
        getText.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
        controller._onCopy()
        controller._onCopy()
        clipboard = 'second'
        await vi.advanceTimersByTimeAsync(250)
        expect(publish).not.toHaveBeenCalled()
        second.resolve(clipboard)
        await vi.advanceTimersByTimeAsync(0)
        first.resolve('first')
        await vi.advanceTimersByTimeAsync(250)
        expect(publish).not.toHaveBeenCalled()
        clipboard = 'external'
        await vi.advanceTimersByTimeAsync(250)
        expect(publish).toHaveBeenCalledOnce()
        expect(publish.mock.calls[0][0]).toMatchObject({params: {query: 'external'}})
    } finally {
        first.resolve('first')
        second.resolve('second')
        monitor.stop()
    }
})

test.for(['\n読む \t', '\u3000読む\u3000'])('copying Search text with surrounding whitespace does not replace the current search (%j)', async (copied, {window}) => {
    let clipboard = '初期値'
    const getText = vi.fn(async () => clipboard)
    const {controller, publish} = setup(getText, window.document)
    const monitor = controller._clipboardMonitor
    try {
        monitor.start()
        await vi.advanceTimersByTimeAsync(0)
        clipboard = copied
        controller._onCopy()

        await vi.advanceTimersByTimeAsync(250)

        expect(publish).not.toHaveBeenCalled()
        expect(controller._queryInput.value).toBe('元の検索')
        clipboard = '外部のコピー'
        await vi.advanceTimersByTimeAsync(250)
        expect(publish).toHaveBeenCalledOnce()
        expect(publish.mock.calls[0][0]).toMatchObject({historyMode: 'clear', params: {query: '外部のコピー'}})
    } finally {
        monitor.stop()
    }
})

test.for([false, true])('a pending clipboard poll cannot undo a newer Search copy baseline (initial=%s)', async (initial, {window}) => {
    const pending = /** @type {PromiseWithResolvers<string>} */ (Promise.withResolvers())
    let clipboard = '初期値'
    const getText = vi.fn(async () => clipboard)
    const {controller, publish} = setup(getText, window.document)
    const monitor = controller._clipboardMonitor
    try {
        if (initial) { getText.mockReturnValueOnce(pending.promise) }
        monitor.start()
        if (!initial) {
            await vi.advanceTimersByTimeAsync(0)
            getText.mockReturnValueOnce(pending.promise)
            vi.advanceTimersByTime(250)
        }
        clipboard = '自分でコピーした語'
        controller._onCopy()
        // The older transport response was captured before this page's copy.
        pending.resolve('古いクリップボード')
        await vi.advanceTimersByTimeAsync(250)

        expect(publish).not.toHaveBeenCalled()
        expect(controller._queryInput.value).toBe('元の検索')
        clipboard = '外部のコピー'
        await vi.advanceTimersByTimeAsync(250)
        expect(publish).toHaveBeenCalledOnce()
        expect(publish.mock.calls[0][0]).toMatchObject({params: {query: '外部のコピー'}})
    } finally {
        pending.resolve('古いクリップボード')
        monitor.stop()
    }
})

test.for([false, true])('copying Search text retires an older clipboard validation (copy read pending=%s)', async (copyReadPending, {window}) => {
    const validation = /** @type {PromiseWithResolvers<boolean>} */ (Promise.withResolvers())
    const copiedText = /** @type {PromiseWithResolvers<string>} */ (Promise.withResolvers())
    let clipboard = '初期値'
    const getText = vi.fn(async () => clipboard)
    const {controller, publish} = setup(getText, window.document)
    const worthy = vi.spyOn(controller._display.application.api, 'isTextLookupWorthy')
        .mockResolvedValue(true)
        .mockReturnValueOnce(validation.promise)
    const monitor = controller._clipboardMonitor
    try {
        monitor.start()
        await vi.advanceTimersByTimeAsync(0)
        clipboard = '以前のクリップボード'
        await vi.advanceTimersByTimeAsync(250)
        expect(worthy).toHaveBeenCalledWith(clipboard, 'ja')

        clipboard = '検索からコピーした語'
        if (copyReadPending) { getText.mockReturnValueOnce(copiedText.promise) }
        controller._onCopy()
        if (!copyReadPending) { await vi.advanceTimersByTimeAsync(0) }
        validation.resolve(true)
        await vi.advanceTimersByTimeAsync(0)

        expect(publish).not.toHaveBeenCalled()
        expect(controller._queryInput.value).toBe('元の検索')
        copiedText.resolve(clipboard)
        await vi.advanceTimersByTimeAsync(250)
        expect(publish).not.toHaveBeenCalled()

        clipboard = '次の外部コピー'
        await vi.advanceTimersByTimeAsync(250)
        expect(publish).toHaveBeenCalledOnce()
        expect(publish.mock.calls[0][0]).toMatchObject({historyMode: 'clear', params: {query: clipboard}})
    } finally {
        validation.resolve(true)
        copiedText.resolve(clipboard)
        monitor.stop()
    }
})
