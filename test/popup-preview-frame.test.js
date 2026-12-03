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

import {describe, expect, vi} from 'vitest';
import {createDomTest} from './fixtures/dom-test.js';

const logError = vi.fn();

vi.mock('../ext/js/core/log.js', () => ({
    log: {
        error: logError,
    },
}));

const test = createDomTest();

describe('PopupPreviewFrame', () => {
    test('looks up only the example text and respects the scan length', async ({window}) => {
        const [{Frontend}, {ThemeController}, {PopupPreviewFrame}] = await Promise.all([
            import('../ext/js/app/frontend.js'),
            import('../ext/js/app/theme-controller.js'),
            import('../ext/js/pages/settings/popup-preview-frame.js'),
        ]);
        window.document.body.innerHTML = `
            <div class="example-text-container">
                <input id="example-text-input" hidden>
                <span id="example-text"></span>
            </div>
            <div class="placeholder-info">This page uses installed dictionaries.</div>
        `;
        vi.stubGlobal('chrome', {runtime: {getURL: () => 'chrome-extension://test/'}});
        const prepareFrontend = vi.spyOn(Frontend.prototype, 'prepare').mockResolvedValue(void 0);
        const prepareTheme = vi.spyOn(ThemeController.prototype, 'prepare').mockImplementation(() => {});
        try {
            /** @type {string[]} */
            const observedTerms = [];
            const termsFind = vi.fn(async (/** @type {string} */ text) => {
                observedTerms.push(text);
                return {dictionaryEntries: [], originalTextLength: 0};
            });
            const api = {
                getLanguageSummaries: async () => [{iso: 'ja', exampleText: '読め'}],
                optionsGet: async () => ({general: {language: 'ja', popupTheme: 'light', popupThemePreset: 'default'}, scanning: {}}),
                termsFind,
                kanjiFind: async () => [],
            };
            const frame = new PopupPreviewFrame(/** @type {any} */ ({api}), /** @type {any} */ ({}), /** @type {any} */ ({}));
            const updateSearch = vi.spyOn(frame, '_updateSearch');
            await frame.prepare();
            await updateSearch.mock.results[0].value;

            const frontend = frame._frontend;
            if (frontend === null) { throw new Error('Preview frontend is unavailable'); }
            frontend._textScanner.setOptions({scanLength: 8, layoutAwareScan: true});
            termsFind.mockClear();
            observedTerms.length = 0;
            await frame._updateSearch();
            expect(observedTerms).toEqual(['読め']);

            frame._exampleText.textContent = '𠮷';
            termsFind.mockClear();
            observedTerms.length = 0;
            await frame._updateSearch();
            expect(observedTerms).toEqual(['𠮷']);

            frame._exampleText.textContent = 'あいうえおかきくけこ';
            termsFind.mockClear();
            observedTerms.length = 0;
            await frame._updateSearch();
            expect(observedTerms).toEqual(['あいうえおかきく']);
        } finally {
            prepareFrontend.mockRestore();
            prepareTheme.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    test('setCustomCss logs popup CSS update failures instead of rejecting', async () => {
        vi.resetModules();
        vi.clearAllMocks();

        const {PopupPreviewFrame} = await import('../ext/js/pages/settings/popup-preview-frame.js');
        const frame = /** @type {import('../ext/js/pages/settings/popup-preview-frame.js').PopupPreviewFrame} */ (Object.create(PopupPreviewFrame.prototype));
        Reflect.set(frame, '_frontend', {
            popup: {
                setCustomCss: vi.fn().mockRejectedValue(new Error('css failed')),
            },
        });

        frame._setCustomCss({css: '.test {}'});
        await Promise.resolve();
        await Promise.resolve();

        expect(logError).toHaveBeenCalled();
    });

    test('setCustomCss ignores disconnected popup frame races', async () => {
        vi.resetModules();
        vi.clearAllMocks();

        const {PopupPreviewFrame} = await import('../ext/js/pages/settings/popup-preview-frame.js');
        const frame = /** @type {import('../ext/js/pages/settings/popup-preview-frame.js').PopupPreviewFrame} */ (Object.create(PopupPreviewFrame.prototype));
        Reflect.set(frame, '_frontend', {
            popup: {
                setCustomCss: vi.fn().mockRejectedValue(new Error('Failed to invoke action displaySetCustomCss: frame state invalid')),
            },
        });

        frame._setCustomCss({css: '.test {}'});
        await Promise.resolve();
        await Promise.resolve();

        expect(logError).not.toHaveBeenCalled();
    });
});
