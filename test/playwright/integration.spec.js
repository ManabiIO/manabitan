/*
 * Copyright (C) 2023-2026  Yomitan Authors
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

import path from 'path';
import JSZip from 'jszip';
import {createServer} from 'node:http';
import {readFileSync} from 'fs';
import {createDictionaryArchiveData} from '../../dev/dictionary-archive-util.js';
import {makeFixturePng, makeMdictFixture} from '../util/mdict-binary-fixture.js';
import {startAnkiMockHttpServer} from '../e2e/anki-mock-http-server.js';
import {createAnkiMockState} from '../e2e/anki-mock-state.js';
import {
    expect,
    root,
    test,
    writeToClipboardFromPage,
} from './playwright-util.js';
import {
    localEnglishMdxDescription,
    localEnglishMdxDictionaryTitle,
    localEnglishMdxFixtureFileName,
    localEnglishMdxLookupGlossary,
    localEnglishMdxLookupTerm,
    localEnglishMdxRevision,
    localMdxDescription,
    localMdxDictionaryTitle,
    localMdxFixtureFileName,
    localMdxLookupGlossary,
    localMdxLookupTerm,
    localMdxRevision,
    mdxListingUrl,
    mdxLookupGlossary,
    mdxLookupTerm,
    setupMdxImportHarness,
} from './mdx-import-harness.js';

const testDictionaryTitle = 'valid-dictionary1';
const japaneseLookupTerm = '読む';
const japaneseLookupReading = 'よむ';
const japaneseLookupGlossary = 'to read';
const defaultImportValidationDictionaryTitles = ['playwright-japanese-reader-a', 'playwright-japanese-reader-b'];
const happyPathDictionaryTitles = ['playwright-japanese-happy-a', 'playwright-japanese-happy-b', 'playwright-japanese-happy-c'];
const happyPathDeckName = 'Playwright Deck';
const happyPathModelName = 'Playwright Model';
const happyPathSeedNotes = [{
    noteId: 9_001,
    cardId: 59_001,
    deckName: happyPathDeckName,
    modelName: happyPathModelName,
    fields: {
        Front: 'existing-front',
        Back: 'existing-back',
    },
    tags: ['manabitan'],
    queue: 2,
    flags: 0,
    findable: true,
}];
const dictionaryFixtureDirectory = path.join(root, 'test', 'data', 'dictionaries', 'valid-dictionary1');
const localMdxFixturePath = path.join(root, 'test', 'data', 'dictionaries', localMdxFixtureFileName);
const localEnglishMdxFixturePath = path.join(root, 'test', 'data', 'dictionaries', localEnglishMdxFixtureFileName);
const clipboardMonitorInitialValue = 'い';
const clipboardMonitorUpdatedValue = 'あ';
/** @type {Map<string, Promise<Array<{title: string, file: {name: string, mimeType: string, buffer: Buffer}}>>>} */
const importValidationDictionaryArchivesPromiseMap = new Map();

/**
 * @template [T=unknown]
 * @param {import('@playwright/test').Page} page
 * @param {string} actionName
 * @param {Record<string, unknown>|undefined} paramsValue
 * @returns {Promise<T>}
 */
async function invokeRuntimeApi(page, actionName, paramsValue = void 0) {
    return await page.evaluate(async ({actionName: messageAction, paramsValue: messageParams}) => {
        return await new Promise((resolve, reject) => {
            chrome.runtime.sendMessage({action: messageAction, params: messageParams}, (/** @type {unknown} */ responseValue) => {
                const error = chrome.runtime.lastError;
                if (error) {
                    reject(new Error(error.message));
                    return;
                }
                const response = /** @type {{error?: {message?: unknown}, result?: unknown}|undefined} */ (responseValue);
                if (response?.error) {
                    const message = typeof response.error.message === 'string' ? response.error.message : 'Unknown runtime API error';
                    reject(new Error(message));
                    return;
                }
                resolve(/** @type {T} */ (response?.result));
            });
        });
    }, {actionName, paramsValue});
}

/**
 * @param {import('settings').Options} optionsFull
 * @returns {import('settings').ProfileOptions}
 */
function getCurrentProfileOptions(optionsFull) {
    const currentProfileIndex = Number.isInteger(optionsFull.profileCurrent) ? optionsFull.profileCurrent : 0;
    const profileOptions = optionsFull.profiles[currentProfileIndex]?.options ?? optionsFull.profiles[0]?.options;
    if (typeof profileOptions === 'undefined') {
        throw new Error('No profile options are available');
    }
    return profileOptions;
}

/**
 * @param {string} dictionaryTitle
 * @returns {import('settings').DictionaryOptions}
 */
function createEnabledDictionaryOption(dictionaryTitle) {
    return {
        name: dictionaryTitle,
        alias: dictionaryTitle,
        enabled: true,
        allowSecondarySearches: false,
        definitionsCollapsible: 'not-collapsible',
        partsOfSpeechFilter: true,
        useDeinflections: true,
        styles: '',
    };
}

/**
 * @param {import('settings').DictionaryOptions[]} configuredDictionaries
 * @param {string} dictionaryTitle
 * @returns {import('settings').DictionaryOptions}
 */
function ensureDictionaryConfigured(configuredDictionaries, dictionaryTitle) {
    let dictionary = configuredDictionaries.find(({name}) => name === dictionaryTitle);
    if (typeof dictionary === 'undefined') {
        dictionary = createEnabledDictionaryOption(dictionaryTitle);
        configuredDictionaries.push(dictionary);
    }
    dictionary.alias = dictionary.alias || dictionaryTitle;
    dictionary.enabled = true;
    return dictionary;
}

/**
 * @param {import('settings').Options} optionsFull
 * @param {string[]} dictionaryTitles
 */
function ensureImportedDictionariesConfigured(optionsFull, dictionaryTitles) {
    for (const profile of optionsFull.profiles) {
        const configuredDictionaries = profile.options.dictionaries;
        for (const dictionaryTitle of dictionaryTitles) {
            ensureDictionaryConfigured(configuredDictionaries, dictionaryTitle);
        }
        if (profile.options.general.mainDictionary === '' && dictionaryTitles.length > 0) {
            profile.options.general.mainDictionary = dictionaryTitles[0];
        }
    }
}

/**
 * @param {string[]} [dictionaryTitles]
 * @returns {Promise<Array<{title: string, file: {name: string, mimeType: string, buffer: Buffer}}>>}
 */
async function getImportValidationDictionaryArchives(dictionaryTitles = defaultImportValidationDictionaryTitles) {
    const cacheKey = JSON.stringify(dictionaryTitles);
    let promise = importValidationDictionaryArchivesPromiseMap.get(cacheKey);
    if (typeof promise !== 'undefined') {
        return await promise;
    }
    promise = Promise.all(dictionaryTitles.map(async (title) => ({
        title,
        file: {
            name: `${title}.zip`,
            mimeType: 'application/x-zip',
            buffer: Buffer.from(await createDictionaryArchiveData(dictionaryFixtureDirectory, title)),
        },
    })));
    importValidationDictionaryArchivesPromiseMap.set(cacheKey, promise);
    return await promise;
}

/**
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function importTestDictionary(page) {
    await importValidationDictionariesFromSettings(page, [testDictionaryTitle]);
}

test.beforeEach(async ({context}) => {
    // Close welcome page if it appears so it doesn't steal focus from the active test page.
    const welcomePage = context.pages().find((page) => page.url().endsWith('/welcome.html'));
    if (welcomePage) {
        await welcomePage.close();
        return;
    }
    try {
        const welcome = await context.waitForEvent('page', {timeout: 5_000});
        if (welcome.url().endsWith('/welcome.html')) {
            await welcome.close();
        }
    } catch (_) {
        // No welcome page in this run; continue.
    }
});

/**
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function waitForSettingsPageReady(page) {
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await expect(page.locator('id=dictionaries')).toBeVisible({timeout: 30_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
async function waitForSearchPageReady(page) {
    await expect(page.locator('html')).toHaveAttribute('data-loaded', 'true', {timeout: 30_000});
    await expect(page.locator('#search-textbox')).toBeVisible({timeout: 30_000});
    await expect(page.locator('#search-button')).toBeEnabled({timeout: 30_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {Array<{name: string, mimeType: string, buffer: Buffer}>} files
 * @returns {Promise<void>}
 */
async function dragAndDropDictionaryFiles(page, files) {
    const dropZone = page.locator('#dictionary-drop-file-zone');
    const serializedFiles = files.map(({name, mimeType, buffer}) => ({
        name,
        mimeType,
        base64: buffer.toString('base64'),
    }));

    await page.evaluate((fileList) => {
        /**
         * @param {string} base64
         * @returns {Uint8Array}
         */
        const base64ToBytes = (base64) => {
            const binary = atob(base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; ++i) {
                bytes[i] = binary.charCodeAt(i);
            }
            return bytes;
        };

        /**
         * @param {string} eventType
         * @returns {void}
         */
        const dispatchDropEvent = (eventType) => {
            const node = document.querySelector('#dictionary-drop-file-zone');
            if (!(node instanceof HTMLElement)) {
                throw new Error('Missing dictionary drop zone');
            }
            const event = new Event(eventType, {bubbles: true, cancelable: true});
            Object.defineProperty(event, 'dataTransfer', {
                configurable: true,
                value: Reflect.get(globalThis, '__manabitanPlaywrightDropTransfer'),
            });
            node.dispatchEvent(event);
        };

        const items = fileList.map(({name, mimeType, base64}) => {
            const file = new File([base64ToBytes(base64)], name, {type: mimeType});
            const entry = {
                isFile: true,
                isDirectory: false,
                name,
                /**
                 * @param {(file: File) => void} resolve
                 * @param {(reason?: unknown) => void} _reject
                 */
                file(resolve, _reject) {
                    resolve(file);
                },
            };
            return {
                kind: 'file',
                type: mimeType,
                webkitGetAsEntry() {
                    return entry;
                },
            };
        });
        Reflect.set(globalThis, '__manabitanPlaywrightDropTransfer', {items});
        Reflect.set(globalThis, '__manabitanPlaywrightDispatchDropEvent', dispatchDropEvent);
        dispatchDropEvent('dragenter');
    }, serializedFiles);

    await expect(dropZone).toHaveClass(/drag-over/, {timeout: 5_000});

    await page.evaluate(() => {
        const dispatchDropEvent = Reflect.get(globalThis, '__manabitanPlaywrightDispatchDropEvent');
        if (typeof dispatchDropEvent !== 'function') {
            throw new Error('Missing synthetic drop event dispatcher');
        }
        dispatchDropEvent('dragover');
        dispatchDropEvent('drop');
        Reflect.deleteProperty(globalThis, '__manabitanPlaywrightDispatchDropEvent');
        Reflect.deleteProperty(globalThis, '__manabitanPlaywrightDropTransfer');
    });

    await expect(dropZone).not.toHaveClass(/drag-over/, {timeout: 5_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} query
 * @returns {Promise<void>}
 */
async function waitForTermsLookupReady(page, query) {
    await expect(async () => {
        const result = /** @type {{dictionaryEntries?: unknown[]}|undefined} */ (await invokeRuntimeApi(page, 'termsFind', {
            text: query,
            details: {
                matchType: 'exact',
                deinflect: true,
                primaryReading: '',
            },
            optionsContext: {
                depth: 0,
                url: page.url(),
            },
        }));
        expect(Array.isArray(result?.dictionaryEntries)).toBe(true);
        expect(result?.dictionaryEntries?.length ?? 0).toBeGreaterThan(0);
    }).toPass({timeout: 30_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} text
 * @returns {Promise<void>}
 */
async function setSettingsPreviewText(page, text) {
    await expect(async () => {
        await page.evaluate((previewText) => {
            const frame = document.querySelector('#popup-preview-frame');
            if (!(frame instanceof HTMLIFrameElement) || frame.contentWindow === null) {
                throw new Error('Missing popup preview frame');
            }
            const targetOrigin = chrome.runtime.getURL('/').replace(/\/$/, '');
            frame.contentWindow.postMessage({action: 'setText', params: {text: previewText}}, targetOrigin);
        }, text);
        const currentText = await page.frameLocator('#popup-preview-frame').locator('#example-text').textContent({timeout: 1_000});
        expect(currentText).toBe(text);
    }).toPass({timeout: 30_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} language
 * @returns {Promise<void>}
 */
async function setCurrentProfileLanguage(page, language) {
    const optionsFull = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
    for (const profile of optionsFull.profiles) {
        profile.options.general.language = language;
    }
    await invokeRuntimeApi(page, 'setAllSettings', {value: optionsFull, source: `playwright-language-${language}`});
    await page.reload();
    await waitForSettingsPageReady(page);
    await expect(page.locator('#language-select')).toHaveValue(language, {timeout: 30_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string[]} [dictionaryTitles]
 * @returns {Promise<string[]>}
 */
async function importValidationDictionariesFromSettings(page, dictionaryTitles = defaultImportValidationDictionaryTitles) {
    const dictionaries = await getImportValidationDictionaryArchives(dictionaryTitles);
    const expectedTitles = dictionaries.map(({title}) => title).sort();

    await invokeRuntimeApi(page, 'purgeDatabase');
    await page.reload();
    await waitForSettingsPageReady(page);
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
    await expect(page.locator('#dictionary-import-modal')).toBeVisible({timeout: 30_000});
    await page.locator('#dictionary-import-file-input').setInputFiles(dictionaries.map(({file}) => file));
    await expect(page.locator('#dictionary-import-modal')).toBeHidden({timeout: 30_000});
    await expect(async () => {
        const info = /** @type {import('dictionary-importer').Summary[]} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        const titles = info.map(({title}) => title).sort();
        expect(titles).toStrictEqual(expectedTitles);
    }).toPass({timeout: 2 * 60 * 1000});
    const optionsFull = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
    ensureImportedDictionariesConfigured(optionsFull, expectedTitles);
    await invokeRuntimeApi(page, 'setAllSettings', {value: optionsFull, source: 'playwright-dictionary-import'});
    await invokeRuntimeApi(page, 'triggerDatabaseUpdated', {type: 'dictionary', cause: 'import'});
    await page.reload();
    await waitForSettingsPageReady(page);
    await expect(page.locator('id=dictionaries')).toHaveText(
        `Dictionaries (${dictionaries.length} installed, ${dictionaries.length} enabled)`,
        {timeout: 2 * 60 * 1000},
    );
    await expect(async () => {
        const info = /** @type {import('dictionary-importer').Summary[]} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        const titles = info.map(({title}) => title).sort();
        expect(titles).toStrictEqual(expectedTitles);
    }).toPass({timeout: 60_000});

    return expectedTitles;
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string[]} expectedTitles
 * @returns {Promise<void>}
 */
async function verifyImportedDictionariesEnabled(page, expectedTitles) {
    await expect(async () => {
        const optionsFull = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
        for (const profile of optionsFull.profiles) {
            for (const title of expectedTitles) {
                const dictionary = profile.options.dictionaries.find((item) => item.name === title);
                expect(dictionary?.enabled).toBe(true);
            }
        }
        const info = /** @type {import('dictionary-importer').Summary[]} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        const importedTitles = info.map(({title}) => title).sort();
        expect(importedTitles).toStrictEqual([...expectedTitles].sort());
    }).toPass({timeout: 30_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {boolean} [viewportOnly]
 * @returns {Promise<string[]>}
 */
async function getResultDictionaryNames(page, viewportOnly = false) {
    return await page.evaluate(({viewportOnly: useViewportOnly}) => {
        const scrollElement = document.querySelector('#content-scroll');
        const scrollRect = scrollElement instanceof HTMLElement ? scrollElement.getBoundingClientRect() : null;
        return [...new Set(
            Array.from(
                document.querySelectorAll('#dictionary-entries .definition-item[data-dictionary], #dictionary-entries .kanji-entry[data-dictionary]'),
                (node) => {
                    if (!(node instanceof HTMLElement)) { return ''; }
                    const dictionary = (node.dataset.dictionary || '').trim();
                    if (dictionary.length === 0) { return ''; }
                    if (useViewportOnly && scrollRect !== null) {
                        const rect = node.getBoundingClientRect();
                        const intersectsViewport = rect.bottom > scrollRect.top && rect.top < scrollRect.bottom;
                        if (!intersectsViewport) { return ''; }
                    }
                    return dictionary;
                },
            ).filter((dictionary) => dictionary.length > 0),
        )];
    }, {viewportOnly});
}

/**
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<{scrollHeight: number, clientHeight: number, scrollTop: number, maxScrollTop: number}>}
 */
async function getContentScrollMetrics(page) {
    return await page.evaluate(() => {
        const scrollElement = document.querySelector('#content-scroll');
        if (!(scrollElement instanceof HTMLElement)) {
            return {scrollHeight: 0, clientHeight: 0, scrollTop: 0, maxScrollTop: 0};
        }
        const {scrollHeight, clientHeight, scrollTop} = scrollElement;
        return {
            scrollHeight,
            clientHeight,
            scrollTop,
            maxScrollTop: Math.max(0, scrollHeight - clientHeight),
        };
    });
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {number} scrollTop
 * @returns {Promise<void>}
 */
async function setContentScrollTop(page, scrollTop) {
    await page.evaluate((nextScrollTop) => {
        const scrollElement = document.querySelector('#content-scroll');
        if (!(scrollElement instanceof HTMLElement)) { return; }
        scrollElement.scrollTo({top: nextScrollTop});
    }, scrollTop);
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string[]} expectedTitles
 * @returns {Promise<{seenNames: string[], initialScrollTop: number, maxObservedScrollTop: number, finalScrollTop: number, scrollHeight: number, clientHeight: number}>}
 */
async function collectDictionaryNamesWhileScrolling(page, expectedTitles) {
    await expect(async () => {
        const {scrollHeight, clientHeight} = await getContentScrollMetrics(page);
        expect(scrollHeight).toBeGreaterThan(clientHeight);
    }).toPass({timeout: 30_000});

    const seenNames = new Set();
    for (const dictionaryName of await getResultDictionaryNames(page, true)) {
        seenNames.add(dictionaryName);
    }

    let metrics = await getContentScrollMetrics(page);
    const initialScrollTop = metrics.scrollTop;
    let maxObservedScrollTop = initialScrollTop;

    while (metrics.scrollTop < metrics.maxScrollTop && seenNames.size < expectedTitles.length) {
        const step = Math.max(120, Math.floor(metrics.clientHeight * 0.6));
        const nextScrollTop = Math.min(metrics.maxScrollTop, metrics.scrollTop + step);
        await setContentScrollTop(page, nextScrollTop);
        await page.waitForTimeout(150);
        metrics = await getContentScrollMetrics(page);
        maxObservedScrollTop = Math.max(maxObservedScrollTop, metrics.scrollTop);
        for (const dictionaryName of await getResultDictionaryNames(page, true)) {
            seenNames.add(dictionaryName);
        }
        if (nextScrollTop === metrics.scrollTop && metrics.scrollTop < metrics.maxScrollTop) {
            break;
        }
    }

    if (metrics.scrollTop < metrics.maxScrollTop) {
        await setContentScrollTop(page, metrics.maxScrollTop);
        await page.waitForTimeout(150);
        metrics = await getContentScrollMetrics(page);
        maxObservedScrollTop = Math.max(maxObservedScrollTop, metrics.scrollTop);
        for (const dictionaryName of await getResultDictionaryNames(page, true)) {
            seenNames.add(dictionaryName);
        }
    }

    return {
        seenNames: [...seenNames].sort(),
        initialScrollTop,
        maxObservedScrollTop,
        finalScrollTop: metrics.scrollTop,
        scrollHeight: metrics.scrollHeight,
        clientHeight: metrics.clientHeight,
    };
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} ankiConnectUrl
 * @returns {Promise<void>}
 */
async function configureAnkiServerViaRuntimeApi(page, ankiConnectUrl) {
    const optionsFull = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
    for (const profile of optionsFull.profiles) {
        profile.options.anki.server = ankiConnectUrl;
        profile.options.anki.apiKey = '';
    }
    await invokeRuntimeApi(page, 'setAllSettings', {value: optionsFull, source: 'playwright-anki-mock'});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} deckName
 * @param {string} modelName
 * @returns {Promise<void>}
 */
async function configureAnkiCardViaUi(page, deckName, modelName) {
    const modal = page.locator('#anki-cards-modal');
    await page.locator('[data-modal-action="show,anki-cards"]').click();
    await expect(modal).toBeVisible({timeout: 30_000});
    await expect(async () => {
        const deckOptions = await modal.locator('select.anki-card-deck option').allTextContents();
        const modelOptions = await modal.locator('select.anki-card-model option').allTextContents();
        expect(deckOptions).toContain(deckName);
        expect(modelOptions).toContain(modelName);
    }).toPass({timeout: 30_000});

    await modal.locator('select.anki-card-deck').selectOption({label: deckName});
    await modal.locator('select.anki-card-model').selectOption({label: modelName});

    const frontField = modal.locator('[data-setting="anki.cardFormats[0].fields.Front.value"]');
    const backField = modal.locator('[data-setting="anki.cardFormats[0].fields.Back.value"]');
    await expect(frontField).toBeVisible({timeout: 30_000});
    await expect(backField).toBeVisible({timeout: 30_000});
    await frontField.fill('{expression}');
    await frontField.blur();
    await backField.fill('{glossary}');
    await backField.blur();

    await expect(async () => {
        const optionsFull = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
        const profileOptions = getCurrentProfileOptions(optionsFull);
        const cardFormat = profileOptions.anki.cardFormats[0];
        expect(cardFormat.deck).toBe(deckName);
        expect(cardFormat.model).toBe(modelName);
        expect(cardFormat.fields.Front.value).toBe('{expression}');
        expect(cardFormat.fields.Back.value).toBe('{glossary}');
    }).toPass({timeout: 30_000});

    await modal.locator('button[data-modal-action="hide"]').click();
    await expect(modal).toBeHidden({timeout: 30_000});
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} query
 * @returns {Promise<void>}
 */
async function runSearch(page, query) {
    await waitForSearchPageReady(page);
    await page.bringToFront();
    const searchTextbox = page.locator('#search-textbox');
    const searchButton = page.locator('#search-button');
    await page.evaluate(() => {
        const input = document.querySelector('#search-textbox');
        if (!(input instanceof HTMLTextAreaElement)) {
            throw new Error('Unable to trace Search textarea events');
        }
        /** @type {Array<{type: string, value: string, trusted: boolean}>} */
        const events = [];
        Reflect.set(globalThis, '__manabitanSearchInputEvents', events);
        for (const type of ['input', 'change', 'focus', 'blur']) {
            input.addEventListener(type, (event) => {
                events.push({
                    type: event.type,
                    value: input.value,
                    trusted: event.isTrusted,
                });
            });
        }
    });
    await searchTextbox.focus();
    await expect(searchTextbox).toBeFocused();
    await searchTextbox.fill(query);
    try {
        await expect(searchTextbox).toHaveValue(query);
    } catch (error) {
        const trace = await page.evaluate(() => ({
            events: Reflect.get(globalThis, '__manabitanSearchInputEvents'),
            debug: Reflect.get(globalThis, '__manabitanSearchDebug'),
            activeElement: document.activeElement?.id ?? '',
            documentFocused: document.hasFocus(),
            url: location.href,
            loaded: document.documentElement.dataset.loaded ?? '',
        }));
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message}\nSearch input trace: ${JSON.stringify(trace)}`);
    }
    await searchButton.click();
}

/**
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<import('@playwright/test').Locator>}
 */
async function waitForSaveButtonEnabled(page) {
    const saveButton = page.locator('.entry .note-actions-container .action-button[data-action="save-note"][data-card-format-index="0"]').first();
    await expect(saveButton).toBeVisible({timeout: 30_000});
    await expect(saveButton).toBeEnabled({timeout: 30_000});
    return saveButton;
}

test('search accepts typing immediately after visible initialization', async ({page, extensionId}) => {
    await page.bringToFront();
    await page.goto(`chrome-extension://${extensionId}/search.html`);
    await waitForSearchPageReady(page);
    const searchTextbox = page.locator('#search-textbox');
    await expect(searchTextbox).toBeFocused();
    await page.keyboard.insertText('日本語');
    await expect(searchTextbox).toHaveValue('日本語');
});

test('search history restores the visited query after leaving an unsubmitted draft', async ({page, extensionId}) => {
    await page.goto('chrome-extension://' + extensionId + '/search.html?query=' + encodeURIComponent('日本'));
    await waitForSearchPageReady(page);
    const input = page.locator('#search-textbox');
    await expect(input).toHaveValue('日本');
    await input.evaluate((node) => {
        if (!(node instanceof HTMLTextAreaElement)) { throw new Error('Missing search box'); }
        node.value = '猫';
        document.querySelector('#search-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    });
    await expect.poll(() => new URL(page.url()).searchParams.get('query')).toBe('猫');
    await input.evaluate((node) => {
        if (!(node instanceof HTMLTextAreaElement)) { throw new Error('Missing search box'); }
        node.value = '途中';
        node.dispatchEvent(new Event('input', {bubbles: true}));
        history.back();
    });
    await expect(input).toHaveValue('日本');
    await page.goForward();
    await expect(input).toHaveValue('猫');
    await page.goBack();
    await expect(input).toHaveValue('日本');
});

test('audio sources and nested popup depth survive edits, reordering and reload', async ({page, extensionId}) => {
    await page.goto('chrome-extension://' + extensionId + '/settings.html');
    await waitForSettingsPageReady(page);
    const options = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
    const profile = options.profiles[0].options;
    profile.scanning.popupNestingMaxDepth = 2;
    profile.audio.sources = [
        {url: 'https://example.test/one', type: 'custom', voice: ''},
        {url: 'https://example.test/two', type: 'custom', voice: ''},
    ];
    await invokeRuntimeApi(page, 'setAllSettings', {value: options, source: 'playwright-audio-sources'});
    await page.reload();
    await waitForSettingsPageReady(page);
    const depth = page.locator('#nested-popups-count');
    await depth.fill('4');
    await depth.press('Tab');
    await page.locator('.settings-item[data-modal-action="show,audio-sources"]').click();
    const urls = page.locator('#audio-source-list input.audio-source-parameter');
    await expect(urls.first()).toHaveValue('https://example.test/one');
    await urls.first().fill('https://example.test/edited');
    await urls.first().press('Tab');
    await page.locator('#audio-source-list #audio-source-move-down').first().click();
    const expected = [{url: 'https://example.test/two'}, {url: 'https://example.test/edited'}];
    await expect.poll(async () => await invokeRuntimeApi(page, 'optionsGetFull')).toMatchObject({
        profiles: [{options: {scanning: {popupNestingMaxDepth: 4}, audio: {sources: expected}}}],
    });
    await page.reload();
    await waitForSettingsPageReady(page);
    await expect(depth).toHaveValue('4');
    await page.locator('.settings-item[data-modal-action="show,audio-sources"]').click();
    await expect(urls.first()).toHaveValue(expected[0].url);
    await expect(urls.nth(1)).toHaveValue(expected[1].url);
});

test('search clipboard', async ({page, extensionId}) => {
    await page.goto(`chrome-extension://${extensionId}/search.html`);
    await waitForSearchPageReady(page);
    await writeToClipboardFromPage(page, clipboardMonitorInitialValue);
    await page.locator('#search-option-clipboard-monitor-container').click();
    await expect(page.locator('#clipboard-monitor-enable')).toBeChecked();

    await expect(async () => {
        await writeToClipboardFromPage(page, clipboardMonitorUpdatedValue);
        await expect(page.locator('#search-textbox')).toHaveValue(clipboardMonitorUpdatedValue);
    }).toPass({timeout: 15_000});
});

test('Japanese Search tries complete spellings before shorter MDX matches', async ({page, extensionId}) => {
    const mdx = makeMdictFixture([
        {key: 'おう', value: 'Short vowel match'},
        {key: 'おおかみ', value: 'Wolf'},
        {key: '日本', value: 'Japan'},
        {key: '日本ご', value: 'Japanese language'},
        {key: 'sushi', value: 'Literal spelling'},
        {key: 'すし', value: 'Kana spelling'},
    ], {title: 'Spelling alternatives'});
    const base = `chrome-extension://${extensionId}`;
    await page.goto(`${base}/settings.html`);
    await waitForSettingsPageReady(page);
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
    await page.locator('#dictionary-import-file-input').setInputFiles({
        name: 'spellings.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes),
    });
    await expect(page.locator('#dictionary-install-count')).toHaveText('1', {timeout: 60_000});
    await waitForTermsLookupReady(page, 'おおかみ');
    for (const [query, definition] of [['ōkami', 'Wolf'], ['日本go', 'Japanese language'], ['日本ka', 'Japan'], ['sushi', 'Literal spelling']]) {
        await page.goto(`${base}/search.html?query=${encodeURIComponent(query)}`);
        await waitForSearchPageReady(page);
        await expect(page.locator('#dictionary-entries .entry').first()).toContainText(definition);
        await expect(page.locator('#search-textbox')).toHaveValue(query);
    }
});

test('MDX image links navigate to the referenced entry without opening the icon', async ({page, extensionId}) => {
    const mdx = makeMdictFixture([
        {key: '日本', value: '<a href="entry://東京"><b><img src="map.png" alt="Tokyo map" width="48" height="48"></b></a>'},
        {key: '東京', value: 'Linked destination'},
    ], {title: 'Linked icons'});
    const mdd = makeMdictFixture([{key: 'map.png', value: makeFixturePng([10, 20, 30, 255])}], {mdd: true});
    const base = `chrome-extension://${extensionId}`;
    await page.goto(`${base}/settings.html`);
    await waitForSettingsPageReady(page);
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
    await page.locator('#dictionary-import-file-input').setInputFiles([
        {name: 'linked.mdx', mimeType: 'application/octet-stream', buffer: Buffer.from(mdx.bytes)},
        {name: 'linked.mdd', mimeType: 'application/octet-stream', buffer: Buffer.from(mdd.bytes)},
    ]);
    await expect(page.locator('#dictionary-install-count')).toHaveText('1', {timeout: 60_000});
    await page.goto(`${base}/search.html`);
    await waitForSearchPageReady(page);
    await waitForTermsLookupReady(page, '日本');
    await runSearch(page, '日本');
    const link = page.getByRole('link', {name: 'Tokyo map'});
    await expect(link.locator('canvas')).toBeVisible();
    await expect(link.locator('a')).toHaveCount(0);
    const pages = page.context().pages();
    await link.locator('.gloss-image-container').click();
    await expect(page.locator('#dictionary-entries')).toContainText('Linked destination');
    expect(page.context().pages()).toEqual(pages);
});

test('chromium settings URL import routes an MDX listing through the browser flow and supports lookup', async ({page, extensionId}) => {
    const extensionBaseUrl = `chrome-extension://${extensionId}`;

    await page.goto(`${extensionBaseUrl}/settings.html`);
    await waitForSettingsPageReady(page);
    await invokeRuntimeApi(page, 'purgeDatabase');
    await page.reload();
    await waitForSettingsPageReady(page);
    await page.locator('input#advanced-checkbox').evaluate((/** @type {HTMLInputElement} */ element) => element.click());

    const harness = await setupMdxImportHarness(page);

    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('button#dictionary-import-button').click();
    await expect(page.locator('#dictionary-import-modal')).toBeVisible({timeout: 30_000});
    await page.locator('#dictionary-import-url-text').fill(mdxListingUrl);
    await page.locator('button#dictionary-import-url-button').click();
    await expect(page.locator('#dictionary-import-source-list .dictionary-import-source')).toHaveCount(1, {timeout: 30_000});
    await page.locator('button#dictionary-import-confirm-button').click();

    await expect(page.locator('id=dictionaries')).toHaveText('Dictionaries (1 installed, 1 enabled)', {timeout: 2 * 60 * 1000});
    await expect(async () => {
        const info = /** @type {Array<{title?: string, description?: string}>} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        expect(info.length).toBe(1);
        expect(info[0]?.title).toBe(localEnglishMdxDictionaryTitle);
        expect(info[0]?.description).toBe(localEnglishMdxDescription);
    }).toPass({timeout: 60_000});

    expect(harness.requestCounts.listing).toBeGreaterThan(0);
    expect(harness.requestCounts.mdx).toBeGreaterThan(0);
    expect(harness.requestCounts.mdd).toBe(0);

    await setCurrentProfileLanguage(page, 'en');
    await page.goto(`${extensionBaseUrl}/search.html`);
    await waitForSearchPageReady(page);
    await waitForTermsLookupReady(page, mdxLookupTerm);
    await runSearch(page, mdxLookupTerm);
    await expect(page.locator('#dictionary-entries .entry').first()).toBeVisible({timeout: 30_000});
    await expect(page.locator('#dictionary-entries')).toContainText(mdxLookupGlossary);
    await expect(async () => {
        const dictionaryNames = await getResultDictionaryNames(page);
        expect(dictionaryNames).toContain(localEnglishMdxDictionaryTitle);
    }).toPass({timeout: 30_000});
});

test('chromium settings drag and drop imports a local MDX fixture, updates preview, and supports lookup', async ({page, extensionId}) => {
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const localMdxFixture = {
        name: localMdxFixtureFileName,
        mimeType: 'application/octet-stream',
        buffer: readFileSync(localMdxFixturePath),
    };

    await page.goto(`${extensionBaseUrl}/settings.html`);
    await waitForSettingsPageReady(page);
    await invokeRuntimeApi(page, 'purgeDatabase');
    await page.reload();
    await waitForSettingsPageReady(page);

    const harness = await setupMdxImportHarness(page, {
        mdxBuffer: localMdxFixture.buffer,
        mdxFileName: localMdxFixture.name,
    });

    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('button#dictionary-import-button').click();
    await expect(page.locator('#dictionary-import-modal')).toBeVisible({timeout: 30_000});
    await dragAndDropDictionaryFiles(page, [localMdxFixture]);
    await expect(page.locator('#dictionary-import-modal')).toBeHidden({timeout: 30_000});

    await expect(page.locator('id=dictionaries')).toHaveText('Dictionaries (1 installed, 1 enabled)', {timeout: 2 * 60 * 1000});
    await expect(async () => {
        const info = /** @type {Array<{title?: string, description?: string, revision?: string}>} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        expect(info.length).toBe(1);
        expect(info[0]?.title).toBe(localMdxDictionaryTitle);
        expect(info[0]?.description).toBe(localMdxDescription);
        expect(info[0]?.revision).toBe(localMdxRevision);
    }).toPass({timeout: 60_000});

    expect(harness.requestCounts.listing).toBe(0);
    expect(harness.requestCounts.mdx).toBe(0);
    expect(harness.requestCounts.mdd).toBe(0);

    await page.locator('#dictionaries-modal button[data-modal-action="hide"]').getByText('Close').click();
    await setSettingsPreviewText(page, localMdxLookupTerm);

    const preview = page.frameLocator('#popup-preview-frame');
    await expect(preview.locator('#example-text')).toHaveText(localMdxLookupTerm, {timeout: 30_000});
    await expect(preview.locator('.placeholder-info')).not.toHaveClass(/placeholder-info-visible/, {timeout: 30_000});

    await page.goto(`${extensionBaseUrl}/search.html`);
    await waitForSearchPageReady(page);
    await waitForTermsLookupReady(page, localMdxLookupTerm);
    await runSearch(page, localMdxLookupTerm);
    await expect(page.locator('#dictionary-entries .entry').first()).toBeVisible({timeout: 30_000});
    await expect(page.locator('#dictionary-entries')).toContainText(localMdxLookupGlossary);
    await expect(async () => {
        const dictionaryNames = await getResultDictionaryNames(page);
        expect(dictionaryNames).toContain(localMdxDictionaryTitle);
    }).toPass({timeout: 30_000});
});

test('chromium settings drag and drop imports an English local MDX fixture, updates preview, and supports lookup', async ({page, extensionId}) => {
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const localEnglishMdxFixture = {
        name: localEnglishMdxFixtureFileName,
        mimeType: 'application/octet-stream',
        buffer: readFileSync(localEnglishMdxFixturePath),
    };

    await page.goto(`${extensionBaseUrl}/settings.html`);
    await waitForSettingsPageReady(page);
    await invokeRuntimeApi(page, 'purgeDatabase');
    await page.reload();
    await waitForSettingsPageReady(page);

    const harness = await setupMdxImportHarness(page, {
        mdxBuffer: localEnglishMdxFixture.buffer,
        mdxFileName: localEnglishMdxFixture.name,
    });

    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('button#dictionary-import-button').click();
    await expect(page.locator('#dictionary-import-modal')).toBeVisible({timeout: 30_000});
    await dragAndDropDictionaryFiles(page, [localEnglishMdxFixture]);
    await expect(page.locator('#dictionary-import-modal')).toBeHidden({timeout: 30_000});

    await expect(page.locator('id=dictionaries')).toHaveText('Dictionaries (1 installed, 1 enabled)', {timeout: 2 * 60 * 1000});
    await expect(async () => {
        const info = /** @type {Array<{title?: string, description?: string, revision?: string}>} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        expect(info.length).toBe(1);
        expect(info[0]?.title).toBe(localEnglishMdxDictionaryTitle);
        expect(info[0]?.description).toBe(localEnglishMdxDescription);
        expect(info[0]?.revision).toBe(localEnglishMdxRevision);
    }).toPass({timeout: 60_000});

    expect(harness.requestCounts.listing).toBe(0);
    expect(harness.requestCounts.mdx).toBe(0);
    expect(harness.requestCounts.mdd).toBe(0);

    await setCurrentProfileLanguage(page, 'en');
    await setSettingsPreviewText(page, localEnglishMdxLookupTerm);

    const preview = page.frameLocator('#popup-preview-frame');
    await expect(preview.locator('#example-text')).toHaveText(localEnglishMdxLookupTerm, {timeout: 30_000});
    await expect(preview.locator('.placeholder-info')).not.toHaveClass(/placeholder-info-visible/, {timeout: 30_000});

    await page.goto(`${extensionBaseUrl}/search.html`);
    await waitForSearchPageReady(page);
    await waitForTermsLookupReady(page, localEnglishMdxLookupTerm);
    await runSearch(page, localEnglishMdxLookupTerm);
    await expect(page.locator('#dictionary-entries .entry').first()).toBeVisible({timeout: 30_000});
    await expect(page.locator('#dictionary-entries')).toContainText(localEnglishMdxLookupGlossary);
    await expect(async () => {
        const dictionaryNames = await getResultDictionaryNames(page);
        expect(dictionaryNames).toContain(localEnglishMdxDictionaryTitle);
    }).toPass({timeout: 30_000});
});

test('chromium settings file picker imports both local MDX fixtures in one batch and supports lookup from each', async ({page, extensionId}) => {
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const localFixtures = [
        {
            name: localMdxFixtureFileName,
            mimeType: 'application/octet-stream',
            buffer: readFileSync(localMdxFixturePath),
        },
        {
            name: localEnglishMdxFixtureFileName,
            mimeType: 'application/octet-stream',
            buffer: readFileSync(localEnglishMdxFixturePath),
        },
    ];

    await page.goto(`${extensionBaseUrl}/settings.html`);
    await waitForSettingsPageReady(page);
    await invokeRuntimeApi(page, 'purgeDatabase');
    await page.reload();
    await waitForSettingsPageReady(page);

    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('button#dictionary-import-button').click();
    await expect(page.locator('#dictionary-import-modal')).toBeVisible({timeout: 30_000});
    await page.locator('#dictionary-import-file-input').setInputFiles(localFixtures);
    await expect(page.locator('#dictionary-import-modal')).toBeHidden({timeout: 30_000});

    await expect(page.locator('id=dictionaries')).toHaveText('Dictionaries (2 installed, 2 enabled)', {timeout: 2 * 60 * 1000});
    await expect(async () => {
        const info = /** @type {Array<{title?: string, description?: string, revision?: string}>} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        const dictionaries = info
            .map(({title, description, revision}) => ({title, description, revision}))
            .sort((a, b) => String(a.title).localeCompare(String(b.title)));
        expect(dictionaries).toStrictEqual([
            {
                title: localEnglishMdxDictionaryTitle,
                description: localEnglishMdxDescription,
                revision: localEnglishMdxRevision,
            },
            {
                title: localMdxDictionaryTitle,
                description: localMdxDescription,
                revision: localMdxRevision,
            },
        ]);
    }).toPass({timeout: 60_000});

    await page.goto(`${extensionBaseUrl}/search.html`);
    await waitForSearchPageReady(page);
    await waitForTermsLookupReady(page, localMdxLookupTerm);
    await runSearch(page, localMdxLookupTerm);
    await expect(page.locator('#dictionary-entries .entry').first()).toBeVisible({timeout: 30_000});
    await expect(page.locator('#dictionary-entries')).toContainText(localMdxLookupGlossary);
    await expect(async () => {
        const dictionaryNames = await getResultDictionaryNames(page);
        expect(dictionaryNames).toContain(localMdxDictionaryTitle);
    }).toPass({timeout: 30_000});

    await page.goto(`${extensionBaseUrl}/settings.html`);
    await waitForSettingsPageReady(page);
    await setCurrentProfileLanguage(page, 'en');

    await page.goto(`${extensionBaseUrl}/search.html`);
    await waitForSearchPageReady(page);
    await waitForTermsLookupReady(page, localEnglishMdxLookupTerm);
    await runSearch(page, localEnglishMdxLookupTerm);
    await expect(page.locator('#dictionary-entries .entry').first()).toBeVisible({timeout: 30_000});
    await expect(page.locator('#dictionary-entries')).toContainText(localEnglishMdxLookupGlossary);
    await expect(async () => {
        const dictionaryNames = await getResultDictionaryNames(page);
        expect(dictionaryNames).toContain(localEnglishMdxDictionaryTitle);
    }).toPass({timeout: 30_000});
});

test('chromium settings drag and drop imports both local MDX fixtures in one batch and supports lookup from each', async ({page, extensionId}) => {
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const localFixtures = [
        {
            name: localMdxFixtureFileName,
            mimeType: 'application/octet-stream',
            buffer: readFileSync(localMdxFixturePath),
        },
        {
            name: localEnglishMdxFixtureFileName,
            mimeType: 'application/octet-stream',
            buffer: readFileSync(localEnglishMdxFixturePath),
        },
    ];

    await page.goto(`${extensionBaseUrl}/settings.html`);
    await waitForSettingsPageReady(page);
    await invokeRuntimeApi(page, 'purgeDatabase');
    await page.reload();
    await waitForSettingsPageReady(page);

    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('button#dictionary-import-button').click();
    await expect(page.locator('#dictionary-import-modal')).toBeVisible({timeout: 30_000});
    await dragAndDropDictionaryFiles(page, localFixtures);
    await expect(page.locator('#dictionary-import-modal')).toBeHidden({timeout: 30_000});

    await expect(page.locator('id=dictionaries')).toHaveText('Dictionaries (2 installed, 2 enabled)', {timeout: 2 * 60 * 1000});
    await expect(async () => {
        const info = /** @type {Array<{title?: string, description?: string, revision?: string}>} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        const dictionaries = info
            .map(({title, description, revision}) => ({title, description, revision}))
            .sort((a, b) => String(a.title).localeCompare(String(b.title)));
        expect(dictionaries).toStrictEqual([
            {
                title: localEnglishMdxDictionaryTitle,
                description: localEnglishMdxDescription,
                revision: localEnglishMdxRevision,
            },
            {
                title: localMdxDictionaryTitle,
                description: localMdxDescription,
                revision: localMdxRevision,
            },
        ]);
    }).toPass({timeout: 60_000});

    await page.goto(`${extensionBaseUrl}/search.html`);
    await waitForSearchPageReady(page);
    await waitForTermsLookupReady(page, localMdxLookupTerm);
    await runSearch(page, localMdxLookupTerm);
    await expect(page.locator('#dictionary-entries .entry').first()).toBeVisible({timeout: 30_000});
    await expect(page.locator('#dictionary-entries')).toContainText(localMdxLookupGlossary);
    await expect(async () => {
        const dictionaryNames = await getResultDictionaryNames(page);
        expect(dictionaryNames).toContain(localMdxDictionaryTitle);
    }).toPass({timeout: 30_000});

    await page.goto(`${extensionBaseUrl}/settings.html`);
    await waitForSettingsPageReady(page);
    await setCurrentProfileLanguage(page, 'en');

    await page.goto(`${extensionBaseUrl}/search.html`);
    await waitForSearchPageReady(page);
    await waitForTermsLookupReady(page, localEnglishMdxLookupTerm);
    await runSearch(page, localEnglishMdxLookupTerm);
    await expect(page.locator('#dictionary-entries .entry').first()).toBeVisible({timeout: 30_000});
    await expect(page.locator('#dictionary-entries')).toContainText(localEnglishMdxLookupGlossary);
    await expect(async () => {
        const dictionaryNames = await getResultDictionaryNames(page);
        expect(dictionaryNames).toContain(localEnglishMdxDictionaryTitle);
    }).toPass({timeout: 30_000});
});

test('settings restore preserves custom templates and rejects a damaged second profile', async ({page, extensionId}) => {
    await page.goto('chrome-extension://' + extensionId + '/settings.html');
    await waitForSettingsPageReady(page);
    const options = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
    const input = page.locator('#settings-import-file');
    options.profiles[0].name = 'Restored profile';
    options.profiles[0].options.anki.fieldTemplates = '';
    await input.setInputFiles({name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({version: 0, options}))});
    await page.locator('#settings-import-warning-modal .settings-import-warning-import-button.danger').click();
    const restored = {profiles: [{name: 'Restored profile', options: {anki: {fieldTemplates: ''}}}]};
    await expect.poll(async () => await invokeRuntimeApi(page, 'optionsGetFull')).toMatchObject(restored);

    const damaged = {...options, profiles: [{...options.profiles[0], name: 'Unexpected'}, {options: null}]};
    await input.setInputFiles({name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({version: 0, options: damaged}))});
    await expect(page.locator('#settings-import-error-message')).toContainText('profile 2');
    expect(await invokeRuntimeApi(page, 'optionsGetFull')).toMatchObject(restored);
});

test('bulk dictionary settings reflect installed rows and preserve frequency-only preferences', async ({page, extensionId}) => {
    await page.goto(`chrome-extension://${extensionId}/settings.html`);
    await waitForSettingsPageReady(page);
    await importValidationDictionariesFromSettings(page, ['Definitions']);
    const zip = new JSZip();
    zip.file('index.json', JSON.stringify({title: 'Ranks', revision: '1', format: 3}));
    zip.file('term_meta_bank_1.json', JSON.stringify([['読む', 'freq', 42]]));
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    await page.locator('#dictionary-import-button').click();
    await page.locator('#dictionary-import-file-input').setInputFiles({
        name: 'ranks.zip', mimeType: 'application/zip', buffer: await zip.generateAsync({type: 'nodebuffer'}),
    });
    await expect(page.locator('#dictionary-install-count')).toHaveText('2', {timeout: 60_000});
    const all = page.locator('#all-dictionaries-enabled');
    await expect(all).toBeChecked();
    await page.locator('#dictionary-list .dictionary-enabled').first().evaluate((/** @type {HTMLInputElement} */ input) => input.click());
    await expect(all).toHaveJSProperty('indeterminate', true);
    await expect(page.locator('#dictionary-enabled-count')).toHaveText('1');
    await all.evaluate((/** @type {HTMLInputElement} */ input) => input.click());
    await expect(page.locator('#dictionary-enabled-count')).toHaveText('2');
    await expect(all).toHaveJSProperty('indeterminate', false);
    await all.evaluate((/** @type {HTMLInputElement} */ input) => input.click());
    await expect(page.locator('#dictionary-enabled-count')).toHaveText('0');
    await expect(page.locator('#dictionary-list .dictionary-item-title-container[data-enabled="false"]')).toHaveCount(2);
    await all.evaluate((/** @type {HTMLInputElement} */ input) => input.click());
    await expect(page.locator('#dictionary-enabled-count')).toHaveText('2');
    await page.locator('#dictionaries-modal .modal-footer [data-modal-action="hide"]').click();
    await page.locator('#advanced-checkbox').evaluate((/** @type {HTMLInputElement} */ input) => {
        if (!input.checked) { input.click(); }
    });
    const open = page.locator('.settings-item[data-modal-action="show,collapsible-dictionaries"]');
    await open.click();
    const selects = page.locator('#collapsible-dictionary-list .definitions-collapsible');
    await expect(selects).toHaveCount(2);
    await selects.last().selectOption('collapsed');
    await expect(selects.first()).toHaveValue('collapsed');
    await selects.first().selectOption('force-expanded');
    await expect(selects.last()).toHaveValue('force-expanded');
    await page.reload();
    await waitForSettingsPageReady(page);
    await open.click();
    await expect(selects.first()).toHaveValue('force-expanded');
    const options = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
    expect(options.profiles[0].options.dictionaries).toEqual(expect.arrayContaining([
        expect.objectContaining({name: 'Definitions', definitionsCollapsible: 'force-expanded'}),
        expect.objectContaining({name: 'Ranks', definitionsCollapsible: 'not-collapsible'}),
    ]));
});

test('dictionary checks stay available after a no-updates result', async ({page, extensionId}) => {
    await page.goto('chrome-extension://' + extensionId + '/settings.html');
    await waitForSettingsPageReady(page);
    await importValidationDictionariesFromSettings(page, ['Reader Dictionary 1']);
    const options = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
    options.profiles[0].options.general.showAdvanced = true;
    await invokeRuntimeApi(page, 'setAllSettings', {value: options, source: 'playwright-dictionary-checks'});
    await page.reload();
    await waitForSettingsPageReady(page);
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();
    const updates = page.locator('#dictionary-check-updates');
    await updates.click();
    await expect(updates).toHaveText('No updates');
    await expect(updates).toBeEnabled();
    await updates.click();
    await page.locator('#dictionary-check-integrity').click();
    await expect(page.locator('#dictionary-list .dictionary-integrity-button-check')).toBeVisible();
    await expect(page.locator('#dictionary-error')).toBeHidden();
    await expect(updates).toBeEnabled();
});

test('a stale delete cannot remove a newly installed dictionary in Chromium', async ({page, extensionId}) => {
    const dictionaryTitle = 'Reader Dictionary 1';
    await page.goto('chrome-extension://' + extensionId + '/settings.html');
    await waitForSettingsPageReady(page);
    await importValidationDictionariesFromSettings(page, [dictionaryTitle]);
    const [original] = /** @type {import('dictionary-importer').Summary[]} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
    expect(original.storageGenerationId).toBeTruthy();
    await invokeRuntimeApi(page, 'deleteDictionaryByTitle', {dictionaryTitle, expectedGenerationId: original.storageGenerationId});
    expect(await invokeRuntimeApi(page, 'getDictionaryInfo')).toEqual([]);
    await importValidationDictionariesFromSettings(page, [dictionaryTitle]);
    const [current] = /** @type {import('dictionary-importer').Summary[]} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
    expect(current.storageGenerationId).not.toBe(original.storageGenerationId);
    await expect(invokeRuntimeApi(page, 'deleteDictionaryByTitle', {dictionaryTitle, expectedGenerationId: original.storageGenerationId})).rejects.toThrow('has changed');
    expect(await invokeRuntimeApi(page, 'getDictionaryInfo')).toMatchObject([{title: dictionaryTitle, storageGenerationId: current.storageGenerationId}]);
});

test('a renamed dictionary update preserves its alias and selectors after settings reload', async ({page, extensionId}) => {
    const before = 'Reader Dictionary 1';
    const after = 'Reader Dictionary 2';
    const alias = 'My reading dictionary';
    await page.goto('chrome-extension://' + extensionId + '/settings.html');
    await waitForSettingsPageReady(page);
    await importValidationDictionariesFromSettings(page, [before]);
    const options = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
    const {general, dictionaries} = options.profiles[0].options;
    const entry = dictionaries.find(({name}) => name === before);
    if (!entry) { throw new Error('Initial dictionary is missing'); }
    entry.alias = alias;
    general.mainDictionary = before;
    general.sortFrequencyDictionary = before;
    general.popupBlurByFrequencyDictionary = before;
    await invokeRuntimeApi(page, 'setAllSettings', {value: options, source: 'playwright-renamed-update'});
    await page.reload();
    await waitForSettingsPageReady(page);
    await page.locator('.settings-item[data-modal-action="show,dictionaries"]').click();

    const [selected] = /** @type {import('dictionary-importer').Summary[]} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
    if (!selected.storageGenerationId) { throw new Error('Missing original dictionary generation'); }
    const [{file}] = await getImportValidationDictionaryArchives([after]);
    const server = createServer((_request, response) => {
        response.writeHead(200, {'Content-Type': 'application/zip', 'Content-Length': file.buffer.length, 'Access-Control-Allow-Origin': '*'});
        response.end(file.buffer);
    });
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve(void 0));
        });
        const address = server.address();
        if (!address || typeof address === 'string') { throw new Error('Missing dictionary server address'); }
        await page.locator('#dictionary-confirm-update-modal').evaluate((modal, {title, url, generationId}) => {
            modal.dataset.dictionaryTitle = title;
            modal.dataset.expectedGenerationId = generationId;
            modal.dataset.downloadUrl = url;
            modal.querySelector('button#dictionary-confirm-update-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));
        }, {title: before, generationId: selected.storageGenerationId, url: 'http://127.0.0.1:' + address.port + '/book.zip'});
        await verifyImportedDictionariesEnabled(page, [after]);
        await expect(page.locator('.dictionary-import-progress:visible')).toHaveCount(0);
        await page.reload();
        await waitForSettingsPageReady(page);
        const [installed] = /** @type {import('dictionary-importer').Summary[]} */ (await invokeRuntimeApi(page, 'getDictionaryInfo'));
        expect(installed).toMatchObject({title: after, replacedDictionaryTitle: before, sourceTitle: after, importSuccess: true});
        expect(installed.transientUpdateStage).toBeUndefined();
        const saved = /** @type {import('settings').Options} */ (await invokeRuntimeApi(page, 'optionsGetFull'));
        expect(saved.profiles[0].options.dictionaries).toMatchObject([{name: after, alias, enabled: true}]);
        expect(saved.profiles[0].options.general).toMatchObject({mainDictionary: after, sortFrequencyDictionary: after, popupBlurByFrequencyDictionary: after});
    } finally {
        await new Promise((resolve) => { server.close(resolve); });
    }
});

test('chromium happy path covers multi-dictionary import, lookup scroll, and Anki add', async ({page, extensionId}) => {
    const extensionBaseUrl = `chrome-extension://${extensionId}`;
    const mockState = createAnkiMockState();
    const localServer = await startAnkiMockHttpServer(mockState);

    try {
        mockState.beginScenario('playwright-happy-path-settings', happyPathSeedNotes);

        await page.goto(`${extensionBaseUrl}/settings.html`);
        await waitForSettingsPageReady(page);

        const importedTitles = await importValidationDictionariesFromSettings(page, happyPathDictionaryTitles);
        await verifyImportedDictionariesEnabled(page, importedTitles);
        await configureAnkiServerViaRuntimeApi(page, localServer.ankiConnectUrl);
        await page.reload();
        await waitForSettingsPageReady(page);

        const ankiEnableCheckbox = page.locator('[data-setting="anki.enable"]');
        if (!(await ankiEnableCheckbox.isChecked())) {
            await page.locator('.toggle', {has: ankiEnableCheckbox}).click();
        }
        await expect(page.locator('#anki-error-message')).toHaveText('Connected', {timeout: 30_000});
        await configureAnkiCardViaUi(page, happyPathDeckName, happyPathModelName);

        mockState.beginScenario('playwright-happy-path-search', happyPathSeedNotes);

        await page.setViewportSize({width: 1280, height: 320});
        await page.goto(`${extensionBaseUrl}/search.html`);
        await waitForSearchPageReady(page);
        await waitForTermsLookupReady(page, japaneseLookupTerm);
        const lookup = /** @type {import('translator').FindTermsResult} */ (await invokeRuntimeApi(page, 'termsFind', {
            text: japaneseLookupTerm,
            details: {matchType: 'exact', deinflect: true, primaryReading: ''},
            optionsContext: {depth: 0, url: page.url()},
        }));
        const headwords = lookup.dictionaryEntries.flatMap((entry) => entry.headwords);
        expect(headwords.length).toBeGreaterThan(0);
        for (const headword of headwords) {
            expect(headword).toMatchObject({term: japaneseLookupTerm, reading: japaneseLookupReading});
        }
        await runSearch(page, japaneseLookupTerm);
        await expect(page.locator('#dictionary-entries .entry')).toBeVisible({timeout: 30_000});
        await expect(page.locator('#dictionary-entries .headword-reading').first()).toHaveText(new RegExp(japaneseLookupReading));
        await expect(page.locator('#dictionary-entries')).toContainText(japaneseLookupGlossary);
        await expect(async () => {
            const dictionaryNames = await getResultDictionaryNames(page);
            expect(dictionaryNames).toEqual(expect.arrayContaining(importedTitles));
        }).toPass({timeout: 30_000});

        const scrollSummary = await collectDictionaryNamesWhileScrolling(page, importedTitles);
        expect(scrollSummary.scrollHeight).toBeGreaterThan(scrollSummary.clientHeight);
        expect(scrollSummary.maxObservedScrollTop).toBeGreaterThan(scrollSummary.initialScrollTop);
        expect(scrollSummary.seenNames).toEqual(expect.arrayContaining(importedTitles));

        await setContentScrollTop(page, 0);
        await page.waitForTimeout(150);

        const saveButton = await waitForSaveButtonEnabled(page);
        await saveButton.click();

        await expect(async () => {
            const addNoteActions = mockState.getScenarioState().actions.filter(({action}) => action === 'addNote');
            expect(addNoteActions).toHaveLength(1);
        }).toPass({timeout: 30_000});

        const addNoteAction = mockState.getScenarioState().actions.find(({action}) => action === 'addNote');
        const note = /** @type {import('anki').Note|undefined} */ (addNoteAction?.params?.note);
        expect(note).toBeDefined();
        expect(note?.deckName).toBe(happyPathDeckName);
        expect(note?.modelName).toBe(happyPathModelName);
        expect(note?.fields).toMatchObject({
            Front: japaneseLookupTerm,
        });
        expect(String(note?.fields?.Back || '')).toContain(japaneseLookupGlossary);
    } finally {
        await localServer.close();
    }
});
