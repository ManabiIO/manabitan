/*
 * Copyright (C) 2023-2025  Yomitan Authors
 * Copyright (C) 2016-2022  Yomichan Authors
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
import {AccessibilityController} from '../accessibility/accessibility-controller.js';
import {AnkiConnect, createAnkiConnectionGuard} from '../comm/anki-connect.js';
import {ClipboardMonitor} from '../comm/clipboard-monitor.js';
import {ClipboardReader} from '../comm/clipboard-reader.js';
import {Mecab} from '../comm/mecab.js';
import {YomitanApi} from '../comm/yomitan-api.js';
import {createApiMap, invokeApiMapHandler} from '../core/api-map.js';
import {EventListenerCollection} from '../core/event-listener-collection.js';
import {isDictionaryImportBusyError} from '../core/dictionary-import-busy-error.js';
import {createDictionaryStorageUnavailableError} from '../core/dictionary-storage-unavailable-error.js';
import {ExtensionError} from '../core/extension-error.js';
import {fetchText} from '../core/fetch-utilities.js';
import {parseJson, readResponseJson} from '../core/json.js';
import {logErrorLevelToNumber} from '../core/log-utilities.js';
import {log} from '../core/log.js';
import {isObjectNotArray} from '../core/object-utilities.js';
import {replaceDictionaryNameFieldMarkers} from '../data/anki-template-util.js';
import {getCompletedDictionaryReplacements} from '../data/dictionary-replacement.js';
import {reportDiagnostics, reportDiagnosticsLazy} from '../core/diagnostics-reporter.js';
import {safePerformance} from '../core/safe-performance.js';
import {toError} from '../core/to-error.js';
import {arrayBufferDigest, clone, deferPromise, promiseTimeout} from '../core/utilities.js';
import {generateAnkiNoteMediaFileName, generateAnkiNoteMediaFileNameWithUniqueTimestamp, INVALID_NOTE_ID, isNoteDataValid, mediaFileNameHashOrTimestamp} from '../data/anki-util.js';
import {arrayBufferToBase64} from '../data/array-buffer-util.js';
import {OptionsUtil} from '../data/options-util.js';
import {getAllPermissions, hasPermissions, hasRequiredPermissionsForOptions} from '../data/permissions-util.js';
import {readCodePointsForward} from '../data/string-util.js';
import {DictionaryDatabase} from '../dictionary/dictionary-database.js';
import {Environment} from '../extension/environment.js';
import {CacheMap} from '../general/cache-map.js';
import {ObjectPropertyAccessor} from '../general/object-property-accessor.js';
import {distributeFuriganaInflected, isCodePointJapanese, convertKatakanaToHiragana as jpConvertKatakanaToHiragana} from '../language/ja/japanese.js';
import {getLanguageSummaries, isTextLookupWorthy} from '../language/languages.js';
import {Translator} from '../language/translator.js';
import {AudioDownloader} from '../media/audio-downloader.js';
import {getFileExtensionFromAudioMediaType, getFileExtensionFromImageMediaType} from '../media/media-util.js';
import {ClipboardReaderProxy, DictionaryDatabaseProxy, DictionaryImportNotAdmittedError, DictionaryRuntimeWorkerProxy, OffscreenProxy, TranslatorProxy} from './offscreen-proxy.js';
import {createSchema, normalizeContext} from './profile-conditions-util.js';
import {RequestBuilder} from './request-builder.js';
import {injectStylesheet} from './script-manager.js';

/**
 * A saved profile can outlive the Settings tab or a failed options save.
 * Match only CSS from the immediately preceding archive, once per distinct
 * value across aliases. Skip current CSS on startup.
 * @param {import('settings').Options['profiles']} profiles
 * @param {string} name
 * @param {string} digest
 * @param {string} [currentStyles]
 * @returns {Promise<string|null>}
 */
async function findPreviousDictionaryStyles(profiles, name, digest, currentStyles) {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) { return null; }
    /** @type {Set<string>} */
    const checked = new Set();
    for (const profile of profiles) {
        for (const entry of profile.options.dictionaries) {
            const styles = entry.styles ?? '';
            if (entry.name !== name || typeof styles !== 'string' || styles === currentStyles || checked.has(styles)) { continue; }
            checked.add(styles);
            if (await arrayBufferDigest('SHA-256', new TextEncoder().encode(styles).buffer) === digest) { return styles; }
        }
    }
    return null;
}

/**
 * @param {import('dictionary-importer').Summary} info
 * @returns {boolean}
 */
function hasStyleReplacementReceipt(info) {
    return (
        info.importSuccess === true && !info.transientUpdateStage && !info.replacedDictionaryTitle &&
        info.sourceTitle === info.title && typeof info.styles === 'string' &&
        typeof info.storageGenerationId === 'string' && info.storageGenerationId.length > 0 &&
        typeof info.updateSessionToken === 'string' && info.updateSessionToken.trim().length > 0 &&
        typeof info.previousStylesDigest === 'string'
    );
}

const STARTUP_DIAGNOSTICS_STORAGE_KEY = 'manabitanStartupDiagnostics';
const DICTIONARY_REFRESH_RETRY_DELAYS_MS = [250, 1000, 3000, 10000];
const POST_IMPORT_LOOKUP_WARM_DELAY_MS = 1500;

/**
 * @typedef {object} OwnedDictionaryImportOperation
 * @property {string} ownerId
 * @property {boolean} cancelled Cancellation was requested, not confirmed.
 * @property {boolean} settled The dispatch/forwarding function has returned.
 * @property {boolean} completed An authoritative terminal outcome was observed.
 * @property {boolean} [runtimeAdmissionAttempted]
 * @property {boolean} [reconciliationPending]
 * @property {boolean} [terminalOutcomeUnknown] The worker returned, but publication or rollback was unconfirmed.
 * @property {AbortController} [downloadAbortController]
 * @property {() => void} [responseCleanup]
 * @property {() => void} [responseDetachObserver]
 * @property {(status: import('offscreen').ImportOperationStatus) => void} [responseReconcile]
 */

/**
 * @param {string} url
 * @param {string} contentDisposition
 * @returns {string}
 */
function getDictionaryArchiveFileName(url, contentDisposition) {
    /** @type {Map<string, string>} */
    const parameters = new Map();
    // Quoted parameter values may contain semicolons and escaped quotes.
    for (const match of contentDisposition.matchAll(/(?:^|;)\s*([^=;\s]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g)) {
        const name = match[1].toLowerCase();
        if (name !== 'filename' && name !== 'filename*') { continue; }
        let value = match[2].trim();
        if (value.startsWith('"')) {
            if (!value.endsWith('"')) { continue; }
            value = value.slice(1, -1).replace(/\\(.)/g, '$1');
        }
        if (!parameters.has(name)) { parameters.set(name, value); }
    }
    const candidates = [];
    const extendedName = parameters.get('filename*');
    const encodedMatch = typeof extendedName === 'string' ? /^UTF-8'[^']*'(.*)$/i.exec(extendedName) : null;
    if (encodedMatch !== null) {
        try {
            candidates.push(decodeURIComponent(encodedMatch[1]));
        } catch (_) {
            // Invalid extended parameters fall back to an ordinary filename or URL.
        }
    }
    const ordinaryName = parameters.get('filename');
    if (typeof ordinaryName === 'string') { candidates.push(ordinaryName); }
    try {
        const pathPart = new URL(url).pathname.split('/').reverse().find((part) => part.length > 0);
        if (typeof pathPart === 'string') {
            let decodedName = pathPart;
            try {
                decodedName = decodeURIComponent(pathPart);
            } catch (_) {
                // Preserve malformed URL names without failing the completed download.
            }
            candidates.push(decodedName);
        }
    } catch (_) {
        // The request has already validated its URL; this is only a naming fallback.
    }
    for (const candidate of candidates) {
        // A server-supplied filename is not a filesystem path.
        const name = candidate.split(/[\\/]/).pop()?.trim() ?? '';
        if (name.length > 0 && name !== '.' && name !== '..') { return name; }
    }
    return 'fileFromURL.zip';
}

/**
 * @param {?MessagePort} responsePort
 * @param {unknown} message
 * @returns {boolean}
 */
function postDictionaryImportResponseMessage(responsePort, message) {
    if (responsePort === null) {
        return false;
    }
    try {
        responsePort.postMessage(message);
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * @param {?MessagePort} responsePort
 */
function closeDictionaryImportResponsePort(responsePort) {
    if (responsePort === null) {
        return;
    }
    try {
        responsePort.close();
    } catch (_) {
        // Ignore close failures for dead import response ports.
    }
}

/**
 * This class controls the core logic of the extension, including API calls
 * and various forms of communication between browser tabs and external applications.
 */
export class Backend {
    /**
     * @param {import('../extension/web-extension.js').WebExtension} webExtension
     */
    constructor(webExtension) {
        /** @type {import('../extension/web-extension.js').WebExtension} */
        this._webExtension = webExtension;
        /** @type {Environment} */
        this._environment = new Environment();
        /** @type {AnkiConnect} */
        this._anki = new AnkiConnect();
        /** @type {Mecab} */
        this._mecab = new Mecab();

        /** @type {?OffscreenProxy} */
        let offscreen = null;
        /** @type {?DictionaryRuntimeWorkerProxy} */
        let localDictionaryRuntime = null;
        /** @type {DictionaryDatabase|DictionaryDatabaseProxy} */
        let dictionaryDatabase;
        /** @type {Translator|TranslatorProxy} */
        let translator;
        /** @type {ClipboardReader|ClipboardReaderProxy} */
        let clipboardReader;
        if (!chrome.offscreen) {
            localDictionaryRuntime = new DictionaryRuntimeWorkerProxy('/js/background/offscreen-dictionary-worker.js?opfs-disable');
            dictionaryDatabase = new DictionaryDatabaseProxy(localDictionaryRuntime);
            translator = new TranslatorProxy(localDictionaryRuntime);
            clipboardReader = new ClipboardReader(
                (typeof document === 'object' && document !== null ? document : null),
                '#clipboard-paste-target',
                '#clipboard-rich-content-paste-target',
            );
        } else {
            offscreen = new OffscreenProxy(webExtension);
            dictionaryDatabase = new DictionaryDatabaseProxy(/** @type {import('./offscreen-proxy.js').DictionaryRuntimeMessenger} */ (/** @type {unknown} */ (offscreen)));
            translator = new TranslatorProxy(/** @type {import('./offscreen-proxy.js').DictionaryRuntimeMessenger} */ (/** @type {unknown} */ (offscreen)));
            clipboardReader = new ClipboardReaderProxy(offscreen);
        }
        /** @type {?OffscreenProxy} */
        this._offscreen = offscreen;
        /** @type {?DictionaryRuntimeWorkerProxy} */
        this._localDictionaryRuntime = localDictionaryRuntime;
        /** @type {DictionaryDatabase|DictionaryDatabaseProxy} */
        this._dictionaryDatabase = dictionaryDatabase;
        /** @type {Translator|TranslatorProxy} */
        this._translator = translator;
        /** @type {ClipboardReader|ClipboardReaderProxy} */
        this._clipboardReader = clipboardReader;

        /** @type {ClipboardMonitor} */
        this._clipboardMonitor = new ClipboardMonitor(this._clipboardReader);
        /** @type {?import('settings').Options} */
        this._options = null;
        /** @type {Promise<void>|null} */
        this._optionsMutationTail = null;
        /** @type {import('../data/json-schema.js').JsonSchema[]} */
        this._profileConditionsSchemaCache = [];
        /** @type {WeakMap<import('settings').ProfileOptions, {enabledDictionaryMap: Map<string, import('translation').FindTermDictionary>, textReplacements: (?(import('translation').FindTermsTextReplacement[]))[]}>} */
        this._translatorProfileOptionsCache = new WeakMap();
        /** @type {?string} */
        this._ankiClipboardImageFilenameCache = null;
        /** @type {?string} */
        this._ankiClipboardImageDataUrlCache = null;
        /** @type {?string} */
        this._defaultAnkiFieldTemplates = null;
        /** @type {RequestBuilder} */
        this._requestBuilder = new RequestBuilder();
        /** @type {AudioDownloader} */
        this._audioDownloader = new AudioDownloader(this._requestBuilder);
        /** @type {OptionsUtil} */
        this._optionsUtil = new OptionsUtil();
        /** @type {AccessibilityController} */
        this._accessibilityController = new AccessibilityController();

        /** @type {?number} */
        this._searchPopupTabId = null;
        /** @type {?Promise<{tab: chrome.tabs.Tab, created: boolean}>} */
        this._searchPopupTabCreatePromise = null;
        /** @type {?Promise<void>} */
        this._dictionaryRefreshPromise = null;
        /** @type {number} */
        this._dictionaryRefreshActiveCount = 0;
        /** @type {number} */
        this._dictionaryMaintenanceRevision = 0;
        /** @type {?Promise<void>} */
        this._dictionaryLookupWarmPromise = null;
        /** @type {?string} */
        this._dictionaryLookupWarmQueuedReason = null;
        /** @type {ReturnType<typeof setTimeout>|null} */
        this._dictionaryLookupWarmDelayTimer = null;
        /** @type {(() => void)|null} */
        this._dictionaryLookupWarmDelayResolve = null;
        /** @type {?Promise<void>} */
        this._dictionaryMutationPromise = null;
        /** @type {boolean} */
        this._dictionaryRefreshQueued = false;
        /** @type {ReturnType<typeof setTimeout>|null} */
        this._dictionaryRefreshRetryTimer = null;
        /** @type {number} */
        this._dictionaryRefreshRetryAttempt = 0;
        /** @type {?Promise<void>} */
        this._dictionaryDatabasePreparePromise = null;

        /** @type {boolean} */
        this._isPrepared = false;
        /** @type {boolean} */
        this._prepareError = false;
        /** @type {?Promise<void>} */
        this._preparePromise = null;
        /** @type {boolean} */
        this._prepareInternalSyncComplete = false;
        /** @type {import('core').DeferredPromiseDetails<void>} */
        const {promise, resolve, reject} = deferPromise();
        /** @type {Promise<void>} */
        this._prepareCompletePromise = promise;
        /** @type {() => void} */
        this._prepareCompleteResolve = resolve;
        /** @type {(reason?: unknown) => void} */
        this._prepareCompleteReject = reject;

        /** @type {?string} */
        this._defaultBrowserActionTitle = null;
        /** @type {?import('core').Timeout} */
        this._badgePrepareDelayTimer = null;
        /** @type {?import('log').LogLevel} */
        this._logErrorLevel = null;
        /** @type {?chrome.permissions.Permissions} */
        this._permissions = null;
        /** @type {Map<string, (() => void)[]>} */
        this._applicationReadyHandlers = new Map();

        /* eslint-disable @stylistic/no-multi-spaces */
        /** @type {import('api').ApiMap} */
        this._apiMap = createApiMap([
            ['applicationReady',             this._onApiApplicationReady.bind(this)],
            ['requestBackendReadySignal',    this._onApiRequestBackendReadySignal.bind(this)],
            ['optionsGet',                   this._onApiOptionsGet.bind(this)],
            ['optionsGetProfile',            this._onApiOptionsGetProfile.bind(this)],
            ['optionsGetFull',               this._onApiOptionsGetFull.bind(this)],
            ['optionsGetDictionaryVisibility', this._onApiOptionsGetDictionaryVisibility.bind(this)],
            ['kanjiFind',                    this._onApiKanjiFind.bind(this)],
            ['termsFind',                    this._onApiTermsFind.bind(this)],
            ['parseText',                    this._onApiParseText.bind(this)],
            ['getAnkiConnectVersion',        this._onApiGetAnkiConnectVersion.bind(this)],
            ['isAnkiConnected',              this._onApiIsAnkiConnected.bind(this)],
            ['addAnkiNote',                  this._onApiAddAnkiNote.bind(this)],
            ['updateAnkiNote',               this._onApiUpdateAnkiNote.bind(this)],
            ['getAnkiNotesInfo',             this._onApiGetAnkiNotesInfo.bind(this)],
            ['getAnkiNoteInfo',              this._onApiGetAnkiNoteInfo.bind(this)],
            ['injectAnkiNoteMedia',          this._onApiInjectAnkiNoteMedia.bind(this)],
            ['viewNotes',                    this._onApiViewNotes.bind(this)],
            ['suspendAnkiCardsForNote',      this._onApiSuspendAnkiCardsForNote.bind(this)],
            ['commandExec',                  this._onApiCommandExec.bind(this)],
            ['getTermAudioInfoList',         this._onApiGetTermAudioInfoList.bind(this)],
            ['sendMessageToFrame',           this._onApiSendMessageToFrame.bind(this)],
            ['broadcastTab',                 this._onApiBroadcastTab.bind(this)],
            ['frameInformationGet',          this._onApiFrameInformationGet.bind(this)],
            ['injectStylesheet',             this._onApiInjectStylesheet.bind(this)],
            ['getStylesheetContent',         this._onApiGetStylesheetContent.bind(this)],
            ['getEnvironmentInfo',           this._onApiGetEnvironmentInfo.bind(this)],
            ['clipboardGet',                 this._onApiClipboardGet.bind(this)],
            ['getZoom',                      this._onApiGetZoom.bind(this)],
            ['getDefaultAnkiFieldTemplates', this._onApiGetDefaultAnkiFieldTemplates.bind(this)],
            ['getDictionaryInfo',            this._onApiGetDictionaryInfo.bind(this)],
            ['getDictionaryMaintenanceStatus', this._onApiGetDictionaryMaintenanceStatus.bind(this)],
            ['deleteDictionaryByTitle',      this._onApiDeleteDictionaryByTitle.bind(this)],
            ['replaceDictionaryTitle',       this._onApiReplaceDictionaryTitle.bind(this)],
            ['getDictionaryCounts',          this._onApiGetDictionaryCounts.bind(this)],
            ['getDictionaryTermProbe',       this._onApiGetDictionaryTermProbe.bind(this)],
            ['verifyDictionaryVisibility',   this._onApiVerifyDictionaryVisibility.bind(this)],
            ['debugDictionaryLookupState',   this._onApiDebugDictionaryLookupState.bind(this)],
            ['debugDictionaryStorageState',  this._onApiDebugDictionaryStorageState.bind(this)],
            ['downloadDictionaryArchive',    this._onApiDownloadDictionaryArchive.bind(this)],
            ['setDictionaryImportMode',      this._onApiSetDictionaryImportMode.bind(this)],
            ['getDictionaryImportOperationStatus', this._onApiGetDictionaryImportOperationStatus.bind(this)],
            ['purgeDatabase',                this._onApiPurgeDatabase.bind(this)],
            ['getMedia',                     this._onApiGetMedia.bind(this)],
            ['logGenericErrorBackend',       this._onApiLogGenericErrorBackend.bind(this)],
            ['logIndicatorClear',            this._onApiLogIndicatorClear.bind(this)],
            ['modifySettings',               this._onApiModifySettings.bind(this)],
            ['getSettings',                  this._onApiGetSettings.bind(this)],
            ['setAllSettings',               this._onApiSetAllSettings.bind(this)],
            ['getOrCreateSearchPopup',       this._onApiGetOrCreateSearchPopup.bind(this)],
            ['isTabSearchPopup',             this._onApiIsTabSearchPopup.bind(this)],
            ['triggerDatabaseUpdated',       this._onApiTriggerDatabaseUpdated.bind(this)],
            ['testMecab',                    this._onApiTestMecab.bind(this)],
            ['testYomitanApi',               this._onApiTestYomitanApi.bind(this)],
            ['isTextLookupWorthy',           this._onApiIsTextLookupWorthy.bind(this)],
            ['getTermFrequencies',           this._onApiGetTermFrequencies.bind(this)],
            ['findAnkiNotes',                this._onApiFindAnkiNotes.bind(this)],
            ['openCrossFramePort',           this._onApiOpenCrossFramePort.bind(this)],
            ['getLanguageSummaries',         this._onApiGetLanguageSummaries.bind(this)],
            ['heartbeat',                    this._onApiHeartbeat.bind(this)],
            ['forceSync',                    this._onApiForceSync.bind(this)],
            ['fetchLocalAudioData',          this._onApiFetchLocalAudioData.bind(this)],
        ]);

        /** @type {import('api').PmApiMap} */
        this._pmApiMap = createApiMap([
            ['connectToDatabaseWorker', this._onPmConnectToDatabaseWorker.bind(this)],
            ['importDictionaryOffscreen', this._onPmImportDictionaryOffscreen.bind(this)],
            ['importDictionaryUrlOffscreen', this._onPmImportDictionaryUrlOffscreen.bind(this)],
            ['registerOffscreenPort',   this._onPmApiRegisterOffscreenPort.bind(this)],
        ]);
        /* eslint-enable @stylistic/no-multi-spaces */

        /** @type {Map<string, (params?: import('core').SerializableObject) => Promise<void>>} */
        this._commandHandlers = new Map(/** @type {[name: string, handler: (params?: import('core').SerializableObject) => Promise<void>][]} */ ([
            ['toggleTextScanning', this._onCommandToggleTextScanning.bind(this)],
            ['openInfoPage', this._onCommandOpenInfoPage.bind(this)],
            ['openSettingsPage', this._onCommandOpenSettingsPage.bind(this)],
            ['openReaderJitendexSetup', this._onCommandOpenReaderJitendexSetup.bind(this)],
            ['openSearchPage', this._onCommandOpenSearchPage.bind(this)],
            ['openSearchPageCurrentTab', this._onCommandOpenSearchPageCurrentTab.bind(this)],
            ['openPopupWindow', this._onCommandOpenPopupWindow.bind(this)],
        ]));

        /** @type {YomitanApi} */
        this._yomitanApi = new YomitanApi(this._apiMap, this._offscreen);
        /** @type {CacheMap<string, {originalTextLength: number, textSegments: import('api').ParseTextSegment[]}>} */
        this._textParseCache = new CacheMap(10000, 3600000); // 1 hour idle time, ~32MB per 1000 entries for Japanese
        /** @type {number} */
        this._textParseCacheGeneration = 0;
        /** @type {Record<string, unknown>|null} */
        this._startupDiagnosticsSnapshot = null;
        /** @type {boolean} */
        this._dictionaryImportModeActive = false;
        /** @type {boolean} */
        this._deferredDictionaryRefreshDuringImport = false;
        /** @type {{type: import('backend').DatabaseUpdateType, cause: import('backend').DatabaseUpdateCause}[]} */
        this._pendingDatabaseUpdatedNotifications = [];
        /** @type {number} */
        this._databaseUpdatedNotificationGeneration = 0;
        /** @type {number} */
        this._dictionaryCacheInvalidationGeneration = 0;
        /** @type {number} */
        this._dictionaryCacheInvalidationCompletedGeneration = 0;
        /** @type {Promise<void>|null} */
        this._setDictionaryImportModePromise = null;
        /** @type {Set<string>} */
        this._termContentOptimizationHolds = new Set();
        /** @type {Set<string>} */
        this._pendingOptimizationHoldReleases = new Set();
        /**
         *
         */
        this._termContentOptimizationSessionId = crypto.randomUUID();
        /**
         *
         */
        this._termContentOptimizationRevision = 0;
        /**
         *
         */
        this._termContentOptimizationReady = false;
        /** @type {Set<string>} */
        this._dictionaryImportOwners = new Set();
        /** @type {Map<string, chrome.runtime.Port>} */
        this._dictionaryImportOwnerConnections = new Map();
        /** @type {Set<string>} */
        this._orphanedDictionaryImportOwners = new Set();
        /** @type {Set<string>} */
        this._dictionaryImportOwnerPublications = new Set();
        /** @type {Map<string, import('dictionary-importer').Summary>} */
        this._dictionaryImportPublishedSummaries = new Map();
        /** @type {Map<string, OwnedDictionaryImportOperation>} */
        this._ownedDictionaryImports = new Map();
        /** @type {Record<string, unknown>|null} */
        this._lastDictionaryUrlImportDebug = null;
        /** @type {SharedWorker|null} */
        this._sharedWorkerBridge = null;
        /** @type {boolean} */
        this._sharedWorkerBridgeReconnectScheduled = false;
    }

    /**
     * Initializes the instance.
     * @returns {Promise<void>} A promise which is resolved when initialization completes.
     */
    prepare() {
        if (this._preparePromise === null) {
            if (this._prepareError) {
                const deferred = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
                this._prepareCompletePromise = deferred.promise;
                this._prepareCompleteResolve = deferred.resolve;
                this._prepareCompleteReject = deferred.reject;
                this._prepareError = false;
            }
            const promise = this._prepareInternal();
            this._preparePromise = promise;
            void promise.then(
                () => {
                    this._isPrepared = true;
                    this._prepareCompleteResolve();
                    this._updateBadge();
                },
                (error) => {
                    if (this._preparePromise === promise) {
                        this._preparePromise = null;
                    }
                    this._prepareError = true;
                    this._prepareCompleteReject(error);
                    this._updateBadge();
                },
            );
        }
        return this._prepareCompletePromise;
    }

    // Private

    /**
     * @returns {void}
     */
    _prepareInternalSync() {
        if (isObjectNotArray(chrome.commands) && isObjectNotArray(chrome.commands.onCommand)) {
            const onCommand = this._onWebExtensionEventWrapper(this._onCommand.bind(this));
            chrome.commands.onCommand.addListener(onCommand);
        }

        if (isObjectNotArray(chrome.contextMenus) && isObjectNotArray(chrome.contextMenus.onClicked)) {
            const onContextMenuClicked = this._onWebExtensionEventWrapper(this._onContextMenuClicked.bind(this));
            chrome.contextMenus.onClicked.addListener(onContextMenuClicked);
        }

        if (isObjectNotArray(chrome.tabs) && isObjectNotArray(chrome.tabs.onZoomChange)) {
            const onZoomChange = this._onWebExtensionEventWrapper(this._onZoomChange.bind(this));
            chrome.tabs.onZoomChange.addListener(onZoomChange);
        }

        const onMessage = this._onMessageWrapper.bind(this);
        chrome.runtime.onMessage.addListener(onMessage);
        chrome.runtime.onConnect.addListener(this._onDictionaryImportOwnerConnect.bind(this));

        // On Chrome, this is for receiving messages sent with navigator.serviceWorker, which has the benefit of being able to transfer objects, but doesn't accept callbacks
        (/** @type {ServiceWorkerGlobalScope & typeof globalThis} */ (globalThis)).addEventListener('message', this._onPmMessage.bind(this));
        (/** @type {ServiceWorkerGlobalScope & typeof globalThis} */ (globalThis)).addEventListener('messageerror', this._onPmMessageError.bind(this));

        if (this._canObservePermissionsChanges()) {
            const onPermissionsChanged = this._onWebExtensionEventWrapper(this._onPermissionsChanged.bind(this));
            chrome.permissions.onAdded.addListener(onPermissionsChanged);
            chrome.permissions.onRemoved.addListener(onPermissionsChanged);
        }

        chrome.runtime.onInstalled.addListener(this._onInstalled.bind(this));
    }

    /**
     * @param {chrome.runtime.Port} port
     */
    _onDictionaryImportOwnerConnect(port) {
        let details;
        try {
            details = /** @type {unknown} */ (parseJson(port.name));
        } catch (_) { return; }
        if (!isObjectNotArray(details) || details.name !== 'dictionary-import-owner') { return; }
        const ownerId = details.ownerId;
        this._dictionaryImportOwnerConnections ??= new Map();
        this._orphanedDictionaryImportOwners ??= new Set();
        if (
            typeof ownerId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(ownerId) ||
            this._dictionaryImportOwnerConnections.has(ownerId) || this._dictionaryImportOwnerConnections.size >= 128
        ) {
            port.disconnect();
            return;
        }
        this._dictionaryImportOwnerConnections.set(ownerId, port);
        this._orphanedDictionaryImportOwners.delete(ownerId);
        let disconnected = false;
        const onDisconnect = () => {
            disconnected = true;
            port.onDisconnect.removeListener(onDisconnect);
            if (this._dictionaryImportOwnerConnections.get(ownerId) !== port) { return; }
            this._dictionaryImportOwnerConnections.delete(ownerId);
            this._orphanedDictionaryImportOwners.add(ownerId);
            for (const [operationId, operation] of this._ownedDictionaryImports) {
                if (operation.ownerId !== ownerId) { continue; }
                if (operation.runtimeAdmissionAttempted) {
                    if (!operation.responseCleanup) { this._reconcileOwnedDictionaryImport(operationId); }
                    continue;
                }
                operation.cancelled = true;
                operation.downloadAbortController?.abort();
            }
            // Admitted work retains its mutation lifetime after page loss.
            void this._releaseOrphanedDictionaryImportOwner(ownerId);
        };
        port.onDisconnect.addListener(onDisconnect);
        void (async () => {
            try {
                if (!this._isPrepared) { await this._prepareCompletePromise; }
                if (disconnected) { return; }
                await this._setDictionaryImportMode(true, ownerId);
                if (disconnected) { return; }
                const prefixWildcardsSupported = this._options?.global?.database?.prefixWildcardsSupported;
                port.postMessage({
                    type: 'ready',
                    ownerId,
                    ...(typeof prefixWildcardsSupported === 'boolean' ? {prefixWildcardsSupported} : {}),
                });
            } catch (error) {
                try { port.postMessage({type: 'error', ownerId, message: toError(error).message}); } catch (_) { /* Observer already departed. */ }
                onDisconnect();
                port.disconnect();
            } finally {
                if (disconnected) { void this._releaseOrphanedDictionaryImportOwner(ownerId); }
            }
        })();
    }

    /**
     * @param {string} ownerId
     * @returns {Promise<void>|undefined}
     */
    _releaseOrphanedDictionaryImportOwner(ownerId) {
        if (!this._orphanedDictionaryImportOwners?.has(ownerId)) { return; }
        if (this._dictionaryImportOwnerConnections?.has(ownerId)) { return; }
        if ([...this._ownedDictionaryImports.values()].some((operation) => operation.ownerId === ownerId)) { return; }
        this._orphanedDictionaryImportOwners.delete(ownerId);
        // A disconnected observer proves mutation ownership ended, not that
        // the page finished publishing UI/callbacks. Keep optional maintenance
        // held until explicit completion or the next reconciled backend boot.
        return this._setDictionaryImportMode(false, ownerId, true).catch((error) => {
            reportDiagnostics('dictionary-orphaned-import-owner-release-failed', {ownerId, error: toError(error).message});
        });
    }

    /** @type {import('api').PmApiHandler<'connectToDatabaseWorker'>} */
    async _onPmConnectToDatabaseWorker(_params, ports) {
        if (ports !== null && ports.length > 0) {
            await this._ensureDictionaryDatabaseReady();
            await this._dictionaryDatabase.connectToDatabaseWorker(ports[0]);
        }
    }

    /** @type {import('api').PmApiHandler<'importDictionaryOffscreen'>} */
    async _onPmImportDictionaryOffscreen({archiveContent, details, operationId, ownerId}, ports) {
        const responsePort = ports !== null && ports.length > 0 ? ports[0] : null;
        let admitted = false;
        let failed = false;
        try {
            this._registerDictionaryImportOwner(operationId, ownerId);
            admitted = true;
            if (responsePort === null) {
                throw new Error('Offscreen import response port missing');
            }
            await this._forwardDictionaryImportToRuntime(archiveContent, details, responsePort, operationId, ownerId);
        } catch (error) {
            failed = true;
            postDictionaryImportResponseMessage(responsePort, {type: 'error', error: ExtensionError.serialize(error)});
            closeDictionaryImportResponsePort(responsePort);
        } finally {
            if (admitted) { this._settleDictionaryImportOwnership(operationId, ownerId, failed); }
        }
    }

    /** @type {import('api').PmApiHandler<'importDictionaryUrlOffscreen'>} */
    async _onPmImportDictionaryUrlOffscreen({url, details, operationId, ownerId}, ports) {
        const responsePort = ports !== null && ports.length > 0 ? ports[0] : null;
        let admitted = false;
        let failed = false;
        try {
            this._registerDictionaryImportOwner(operationId, ownerId);
            admitted = true;
            if (responsePort === null) {
                throw new Error('Offscreen import response port missing');
            }
            const normalizedUrl = typeof url === 'string' ? url.trim() : '';
            if (normalizedUrl.length === 0) {
                throw new Error('Dictionary import URL is required');
            }
            this._lastDictionaryUrlImportDebug = {
                stage: 'begin',
                url: normalizedUrl,
                startedAtIso: new Date().toISOString(),
            };
            const downloadTimeoutMs = 120_000;
            try {
                // Without an explicit download progress phase here, fallback URL imports
                // mislabel long download time as the later archive-loading step.
                postDictionaryImportResponseMessage(responsePort, {type: 'progress', progress: {nextStep: true, index: 0, count: 0}});
                const operation = this._ownedDictionaryImports?.get(operationId);
                const controller = new AbortController();
                if (operation) { operation.downloadAbortController = controller; }
                /** @type {Blob} */
                let archiveContent;
                try {
                    archiveContent = await this._downloadDictionaryArchiveBlobViaXhr(normalizedUrl, downloadTimeoutMs, (phase) => {
                        this._lastDictionaryUrlImportDebug = {
                            ...this._lastDictionaryUrlImportDebug,
                            ...phase,
                        };
                    }, (loaded, total) => {
                        postDictionaryImportResponseMessage(responsePort, {type: 'progress', progress: {nextStep: false, index: loaded, count: total}});
                    }, controller.signal);
                } finally {
                    if (operation?.downloadAbortController === controller) { delete operation.downloadAbortController; }
                }
                this._lastDictionaryUrlImportDebug = {
                    ...this._lastDictionaryUrlImportDebug,
                    stage: 'blob-ready',
                    sizeBytes: archiveContent.size,
                    blobReadyAtIso: new Date().toISOString(),
                };
                this._lastDictionaryUrlImportDebug = {
                    ...this._lastDictionaryUrlImportDebug,
                    stage: 'forward-to-runtime',
                    forwardedAtIso: new Date().toISOString(),
                };
                await this._forwardDictionaryImportToRuntime(archiveContent, details, responsePort, operationId, ownerId);
                this._lastDictionaryUrlImportDebug = {
                    ...this._lastDictionaryUrlImportDebug,
                    stage: 'runtime-forwarded',
                    runtimeForwardedAtIso: new Date().toISOString(),
                };
            } catch (error) {
                const normalizedError = toError(error);
                this._lastDictionaryUrlImportDebug = {
                    ...this._lastDictionaryUrlImportDebug,
                    stage: 'error',
                    errorMessage: normalizedError.message,
                    failedAtIso: new Date().toISOString(),
                };
                throw normalizedError;
            }
        } catch (error) {
            failed = true;
            const normalizedError = toError(error);
            this._lastDictionaryUrlImportDebug = {
                ...this._lastDictionaryUrlImportDebug,
                stage: 'error',
                errorMessage: normalizedError.message,
                failedAtIso: new Date().toISOString(),
            };
            postDictionaryImportResponseMessage(responsePort, {type: 'error', error: ExtensionError.serialize(normalizedError)});
            closeDictionaryImportResponsePort(responsePort);
        } finally {
            if (admitted) { this._settleDictionaryImportOwnership(operationId, ownerId, failed); }
        }
    }

    /**
     * @param {string} url
     * @param {number} timeoutMs
     * @param {(details: Record<string, string|number|null>) => void} onPhase
     * @param {(loaded: number, total: number) => void} [onProgress]
     * @param {AbortSignal} [signal]
     * @returns {Promise<Blob>}
     */
    async _downloadDictionaryArchiveBlobViaXhr(url, timeoutMs, onPhase, onProgress = void 0, signal = void 0) {
        return await new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new Error('Dictionary import cancelled before admission'));
                return;
            }
            const request = new XMLHttpRequest();
            const cleanup = () => {
                signal?.removeEventListener('abort', abort);
                request.onload = null;
                request.onerror = null;
                request.onabort = null;
                request.ontimeout = null;
                request.onprogress = null;
                request.onreadystatechange = null;
            };
            /**
             * @param {Error|Event|string} error
             */
            const fail = (error) => {
                cleanup();
                reject(toError(error));
            };
            const abort = () => {
                fail(new Error('Dictionary import cancelled before admission'));
                try {
                    request.abort();
                } catch (_) {
                    // The promise is already rejected and all handlers are detached.
                }
            };
            request.open('GET', url, true);
            request.responseType = 'blob';
            request.timeout = timeoutMs;
            request.onreadystatechange = () => {
                if (request.readyState < XMLHttpRequest.HEADERS_RECEIVED) { return; }
                onPhase({
                    stage: 'fetch-response',
                    status: request.status,
                    contentType: request.getResponseHeader('Content-Type'),
                    contentLength: request.getResponseHeader('Content-Length'),
                    respondedAtIso: new Date().toISOString(),
                });
            };
            request.onload = () => {
                if (!(request.status >= 200 && request.status < 300)) {
                    fail(new Error(`Failed to fetch dictionary archive: ${url} (status=${String(request.status)})`));
                    return;
                }
                const response = /** @type {unknown} */ (request.response);
                const content = response instanceof Blob ? response : new Blob([]);
                if (content.size === 0) {
                    fail(new Error(`Fetched dictionary archive had no content: ${url}`));
                    return;
                }
                cleanup();
                resolve(content);
            };
            request.onerror = () => {
                fail(new Error(`Failed to fetch dictionary archive: ${url}`));
            };
            request.onabort = () => {
                fail(new Error(`Aborted fetching dictionary archive: ${url}`));
            };
            request.ontimeout = () => {
                fail(new Error(`Timed out fetching dictionary archive after ${String(timeoutMs)}ms: ${url}`));
            };
            request.onprogress = (event) => {
                if (typeof onProgress !== 'function' || !event.lengthComputable) { return; }
                onProgress(event.loaded, event.total);
            };
            signal?.addEventListener('abort', abort, {once: true});
            try {
                request.send();
            } catch (error) {
                fail(toError(error));
            }
        });
    }

    /** @type {import('api').PmApiHandler<'registerOffscreenPort'>} */
    async _onPmApiRegisterOffscreenPort(_params, ports) {
        if (ports !== null && ports.length > 0) {
            await this._offscreen?.registerOffscreenPort(ports[0], ports[1] ?? null);
        }
    }

    /**
     * @param {Blob} archiveContent
     * @param {import('dictionary-importer').ImportDetails} details
     * @param {MessagePort} responsePort
     * @param {string} operationId
     * @param {string|undefined} [ownerId]
     * @returns {Promise<void>}
     */
    async _forwardDictionaryImportToRuntime(archiveContent, details, responsePort, operationId, ownerId) {
        const operation = typeof ownerId === 'string' ? this._ownedDictionaryImports.get(operationId) : void 0;
        if (operation && operation.ownerId !== ownerId) { throw new Error('Dictionary import session owner mismatch'); }
        const assertNotCancelled = () => {
            if (operation?.cancelled) { throw new Error('Dictionary import cancelled before admission'); }
        };
        assertNotCancelled();
        if (this._offscreen !== null) {
            await this._offscreen.prepare();
            assertNotCancelled();
            const relay = operation ? this._superviseOwnedDictionaryImport(operationId, responsePort) : null;
            try {
                if (operation) { operation.runtimeAdmissionAttempted = true; }
                await this._offscreen.sendMessageViaPort({action: 'importDictionaryOffscreen', params: {archiveContent, details, operationId}}, [relay?.port ?? responsePort]);
            } catch (error) {
                if (relay) {
                    postDictionaryImportResponseMessage(responsePort, {type: 'error', error: ExtensionError.serialize(error)});
                    // Definite local send failures own no worker mutation;
                    // an acknowledgement failure still retains the live relay.
                    if (operation && error instanceof DictionaryImportNotAdmittedError) {
                        operation.completed = true;
                        relay.close();
                    } else {
                        relay.detachObserver();
                        this._reconcileOwnedDictionaryImport(operationId);
                    }
                }
                throw error;
            }
            return;
        }
        if (this._localDictionaryRuntime !== null) {
            const relay = operation ? this._superviseOwnedDictionaryImport(operationId, responsePort) : null;
            try {
                if (operation) { operation.runtimeAdmissionAttempted = true; }
                await this._localDictionaryRuntime.sendMessageViaPort({action: 'importDictionaryOffscreen', params: {archiveContent, details, operationId}}, [relay?.port ?? responsePort]);
            } catch (error) {
                if (relay) {
                    postDictionaryImportResponseMessage(responsePort, {type: 'error', error: ExtensionError.serialize(error)});
                    // Definite local send failures own no worker mutation;
                    // an acknowledgement failure still retains the live relay.
                    if (operation && error instanceof DictionaryImportNotAdmittedError) {
                        operation.completed = true;
                        relay.close();
                    } else {
                        relay.detachObserver();
                        this._reconcileOwnedDictionaryImport(operationId);
                    }
                }
                throw error;
            }
            return;
        }
        throw new Error('Dictionary runtime import is unavailable');
    }

    /**
     * @param {string} operationId
     * @param {MessagePort} responsePort
     * @returns {{port: MessagePort, close: () => void, detachObserver: () => void}}
     */
    _superviseOwnedDictionaryImport(operationId, responsePort) {
        const operation = this._ownedDictionaryImports.get(operationId);
        const channel = new MessageChannel();
        let closed = false;
        let observerDetached = false;
        const detachObserver = () => {
            if (observerDetached) { return; }
            observerDetached = true;
            responsePort.onmessage = null;
            responsePort.onmessageerror = null;
            closeDictionaryImportResponsePort(responsePort);
        };
        /**
         * @param {unknown} message
         */
        const forward = (message) => {
            if (!observerDetached && !postDictionaryImportResponseMessage(responsePort, message)) { detachObserver(); }
        };
        const close = () => {
            if (closed) { return; }
            closed = true;
            channel.port1.onmessage = null;
            channel.port1.onmessageerror = null;
            channel.port2.onmessage = null;
            channel.port2.onmessageerror = null;
            closeDictionaryImportResponsePort(channel.port1);
            closeDictionaryImportResponsePort(channel.port2);
            detachObserver();
            if (operation?.responseCleanup === close) {
                delete operation.responseCleanup;
                delete operation.responseDetachObserver;
                delete operation.responseReconcile;
            }
        };
        /**
         * @param {import('offscreen').ImportOperationStatus} status
         */
        const reconcile = (status) => {
            if (closed) { return; }
            // A status lookup may beat the original terminal message. Preserve
            // the still-connected observer before retiring its response relay.
            forward(status.state === 'completed' ?
                {type: 'complete', result: status.result} :
                {type: 'error', error: status.error ?? ExtensionError.serialize(new Error(`Dictionary import ${status.state}`))});
            close();
        };
        if (operation) {
            operation.responseCleanup = close;
            operation.responseDetachObserver = detachObserver;
            operation.responseReconcile = reconcile;
        }
        channel.port1.onmessage = (event) => {
            if (closed) { return; }
            /** @type {unknown} */
            const message = event.data;
            const details = isObjectNotArray(message) ? message : null;
            const terminal = details?.type === 'complete' || details?.type === 'error';
            const errorName = isObjectNotArray(details?.error) && typeof details.error.name === 'string' ? details.error.name : '';
            const completion = isObjectNotArray(details?.result) ? details.result : null;
            const outcome = isObjectNotArray(completion?.outcome) ? completion.outcome : null;
            // Completion of response delivery does not settle a mutation whose
            // owner could not confirm publication or rollback.
            if (details?.type === 'complete' && outcome?.status === 'unknown' && operation && this._ownedDictionaryImports.get(operationId) === operation) {
                operation.terminalOutcomeUnknown = true;
            }
            const uncertain = outcome?.status === 'unknown' || (
                details?.type === 'error' && ['DictionaryImportTransportError', 'DictionaryWorkerTransportError', 'OffscreenControlTransportError'].includes(errorName)
            );
            if (terminal && !uncertain && operation && this._ownedDictionaryImports.get(operationId) === operation) {
                const publishedSummary = (details?.type === 'complete' && isObjectNotArray(completion?.result) && (!outcome || outcome.status === 'published')) ?
                    /** @type {import('dictionary-importer').Summary} */ (completion.result) :
                    null;
                const published = publishedSummary !== null;
                if (
                    this._dictionaryImportModeActive &&
                    publishedSummary !== null &&
                    typeof publishedSummary.title === 'string' &&
                    publishedSummary.title.length > 0 &&
                    this._dictionaryImportOwners.has(operation.ownerId)
                ) {
                    this._dictionaryImportPublishedSummaries ??= new Map();
                    this._dictionaryImportPublishedSummaries.set(publishedSummary.title, publishedSummary);
                }
                void this._completeOwnedDictionaryImport(operationId, operation, published).catch((error) => {
                    reportDiagnostics('dictionary-import-owner-completion-failed', {operationId, error: toError(error).message});
                });
            }
            forward(message);
            if (terminal) {
                close();
                if (uncertain) { this._reconcileOwnedDictionaryImport(operationId); }
            }
        };
        channel.port1.onmessageerror = () => {
            if (closed) { return; }
            const error = new Error('Backend dictionary import response channel failed');
            error.name = 'DictionaryImportTransportError';
            forward({type: 'error', error: ExtensionError.serialize(error)});
            // messageerror is a failed delivery, not proof that the mutation or
            // this relay is dead. Preserve later terminal messages from its owner.
            detachObserver();
            this._reconcileOwnedDictionaryImport(operationId);
        };
        return {port: channel.port2, close, detachObserver};
    }

    /**
     * @param {string} operationId
     * @param {string|undefined} ownerId
     * @throws {Error}
     */
    _registerDictionaryImportOwner(operationId, ownerId) {
        if (typeof operationId !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(operationId)) { throw new Error('Invalid dictionary import operation ID'); }
        if (this._ownedDictionaryImports?.has(operationId)) { throw new Error('Duplicate dictionary import operation ID'); }
        if (typeof ownerId === 'undefined') { return; }
        if (!this._dictionaryImportOwners?.has(ownerId)) { throw new Error('Dictionary import session owner is not active'); }
        if (this._ownedDictionaryImports.size >= 128) { throw new Error('Dictionary import ownership registry is full'); }
        this._ownedDictionaryImports.set(operationId, {ownerId, cancelled: false, settled: false, completed: false});
    }

    /**
     * @param {string} operationId
     * @param {string|undefined} ownerId
     * @param {boolean} [failed]
     */
    _settleDictionaryImportOwnership(operationId, ownerId, failed = false) {
        const operation = this._ownedDictionaryImports?.get(operationId);
        if (!operation || operation.ownerId !== ownerId) { return; }
        operation.settled = true;
        // Once dispatch is attempted, a failed acknowledgement does not prove non-admission.
        if (failed && !operation.runtimeAdmissionAttempted) { operation.completed = true; }
        this._retireOwnedDictionaryImport(operationId, operation);
    }

    /**
     * Dispatch settlement, cancellation intent, and mutation completion are
     * separate lifetimes. Keep a live relay or receipt query after cancellation
     * so a publication which already won the race is still announced.
     * @param {string} operationId
     * @param {OwnedDictionaryImportOperation} operation
     */
    _retireOwnedDictionaryImport(operationId, operation) {
        if (this._ownedDictionaryImports.get(operationId) !== operation || !operation.settled) { return; }
        if (operation.completed || (operation.cancelled && !operation.responseCleanup && !operation.reconciliationPending)) {
            this._ownedDictionaryImports.delete(operationId);
            void this._releaseOrphanedDictionaryImportOwner(operation.ownerId);
        }
    }

    /**
     * @param {string} operationId
     * @param {OwnedDictionaryImportOperation} operation
     * @param {boolean} published
     * @returns {Promise<void>}
     */
    async _completeOwnedDictionaryImport(operationId, operation, published) {
        if (operation.completed || this._ownedDictionaryImports.get(operationId) !== operation) { return; }
        operation.completed = true;
        if (published) {
            if (this._dictionaryImportOwners.has(operation.ownerId)) {
                this._dictionaryImportOwnerPublications ??= new Set();
                this._dictionaryImportOwnerPublications.add(operation.ownerId);
            } else {
                try {
                    await this._triggerDatabaseUpdated('dictionary', 'import');
                } catch (error) {
                    // The update path retains its notification and retry; do not
                    // hide an authoritative publication behind refresh failure.
                    reportDiagnostics('dictionary-import-owner-notification-deferred', {operationId, error: toError(error).message});
                }
            }
        }
        this._retireOwnedDictionaryImport(operationId, operation);
    }

    /**
     * @returns {Promise<void>}
     */
    async _prepareInternal() {
        const prepareStartedAt = safePerformance.now();
        /** @type {Array<{phase: string, durationMs: number}>} */
        const preparePhases = [];
        // Publish the held startup state before any ordinary runtime request.
        // This also fences a surviving offscreen worker from a prior backend.
        this._syncTermContentOptimizationState();
        reportDiagnostics('backend-prepare-begin', {
            context: self.constructor?.name ?? 'unknown',
        });
        /**
         * @param {string} phase
         * @param {number} startedAt
         */
        const recordPhase = (phase, startedAt) => {
            preparePhases.push({
                phase,
                durationMs: Math.max(0, safePerformance.now() - startedAt),
            });
        };
        /**
         * @template T
         * @param {string} phase
         * @param {() => Promise<T>} callback
         * @returns {Promise<T>}
         */
        const measureAsyncPhase = async (phase, callback) => {
            const startedAt = safePerformance.now();
            try {
                return await callback();
            } finally {
                recordPhase(phase, startedAt);
            }
        };
        try {
            if (!this._prepareInternalSyncComplete) {
                const startedAt = safePerformance.now();
                this._prepareInternalSync();
                this._prepareInternalSyncComplete = true;
                recordPhase('_prepareInternalSync', startedAt);
            }

            const permissionsPromise = measureAsyncPhase('getAllPermissions', async () => await getAllPermissions());
            const requestBuilderPreparePromise = measureAsyncPhase('requestBuilder.prepare', async () => {
                await this._requestBuilder.prepare();
            });
            const environmentPreparePromise = measureAsyncPhase('environment.prepare', async () => {
                await this._environment.prepare();
            });
            let offscreenPreparePromise = Promise.resolve();
            if (this._offscreen !== null) {
                offscreenPreparePromise = measureAsyncPhase('offscreen.prepare', async () => {
                    await this._offscreen?.prepare();
                });
            }
            const optionsUtilPreparePromise = measureAsyncPhase('optionsUtil.prepare', async () => {
                await this._optionsUtil.prepare();
            });
            const defaultTemplatesPromise = measureAsyncPhase('fetch(default-anki-field-templates)', async () => (
                await fetchText('/data/templates/default-anki-field-templates.handlebars')
            ).trim());

            this._permissions = await permissionsPromise;
            this._defaultBrowserActionTitle = this._getBrowserIconTitle();
            this._badgePrepareDelayTimer = setTimeout(() => {
                this._badgePrepareDelayTimer = null;
                this._updateBadge();
            }, 1000);
            this._updateBadge();

            log.on('logGenericError', this._onLogGenericError.bind(this));

            await Promise.all([
                requestBuilderPreparePromise,
                environmentPreparePromise,
                offscreenPreparePromise,
            ]);
            this._clipboardReader.browser = this._environment.getInfo().browser;

            // if this is Firefox and therefore not running in Service Worker, we need to use a SharedWorker to setup a MessageChannel to postMessage with the popup
            if (this._isWindowBackgroundRuntime()) {
                const startedAt = safePerformance.now();
                this._setupSharedWorkerBridge();
                recordPhase('sharedWorkerBridge.setup', startedAt);
            }
            let dictionaryStartupError = null;
            try {
                await measureAsyncPhase('dictionaryDatabase.prepare', () => this._ensureDictionaryDatabaseReady());
            } catch (error) {
                // Keep settings and explicit database recovery reachable. All
                // dictionary reads still require the storage owner to open.
                dictionaryStartupError = toError(error);
                log.error(dictionaryStartupError);
            }

            // Preparing the worker database also prepares its translator.
            if (this._translator instanceof Translator) {
                this._translator.prepare();
            }

            await optionsUtilPreparePromise;
            this._defaultAnkiFieldTemplates = await defaultTemplatesPromise;
            {
                const startedAt = safePerformance.now();
                this._options = await this._optionsUtil.load();
                recordPhase('optionsUtil.load', startedAt);
            }

            const dictionaryOptionsPruneSummary = await measureAsyncPhase('pruneStaleProfileDictionaryOptions', async () => (
                await this._pruneStaleProfileDictionaryOptions(dictionaryStartupError)
            ));
            await measureAsyncPhase('captureStartupCleanupDiagnostics', async () => {
                await this._captureStartupCleanupDiagnostics(dictionaryOptionsPruneSummary);
            });
            await measureAsyncPhase('reportStartupHealthCheck', async () => {
                await this._reportStartupHealthCheck(dictionaryStartupError);
            });

            {
                const startedAt = safePerformance.now();
                this._applyOptions('background');
                recordPhase('applyOptions(background)', startedAt);
            }

            if (dictionaryStartupError === null) {
                await measureAsyncPhase('reconcileInstalledDictionaryVisibilityStartup', async () => {
                    await this._reconcileInstalledDictionaryVisibilityStartup();
                });
            }

            {
                const startedAt = safePerformance.now();
                this._attachOmniboxListener();
                recordPhase('attachOmniboxListener', startedAt);
            }

            const optionsStartedAt = safePerformance.now();
            const options = this._getProfileOptions({current: true}, false);
            recordPhase('getProfileOptions(current)', optionsStartedAt);
            if (options.general.showGuide) {
                void this._openWelcomeGuidePageOnce();
            }

            {
                const startedAt = safePerformance.now();
                this._clipboardMonitor.on('change', this._onClipboardTextChange.bind(this));
                recordPhase('clipboardMonitor.on(change)', startedAt);
            }

            this._termContentOptimizationReady = true;
            this._syncTermContentOptimizationState();
            this._sendMessageAllTabsIgnoreResponse({action: 'applicationBackendReady'});
            this._sendMessageIgnoreResponse({action: 'applicationBackendReady'});
            reportDiagnostics('backend-prepare-complete', {
                totalElapsedMs: Math.max(0, safePerformance.now() - prepareStartedAt),
                phaseCount: preparePhases.length,
                slowestPhases: [...preparePhases].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10),
                phases: preparePhases,
            });
        } catch (e) {
            reportDiagnostics('backend-prepare-failed', {
                totalElapsedMs: Math.max(0, safePerformance.now() - prepareStartedAt),
                phaseCount: preparePhases.length,
                slowestPhases: [...preparePhases].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10),
                phases: preparePhases,
                message: e instanceof Error ? e.message : String(e),
            });
            log.error(e);
            throw e;
        } finally {
            if (this._badgePrepareDelayTimer !== null) {
                clearTimeout(this._badgePrepareDelayTimer);
                this._badgePrepareDelayTimer = null;
            }
        }
    }

    // Event handlers

    /**
     * @param {import('clipboard-monitor').EventArgument<'change'>} details
     */
    async _onClipboardTextChange({text}) {
        // Only update if tab does not exist
        if (await this._tabExists('/search.html')) { return; }

        const {
            general: {language},
            clipboard: {maximumSearchLength},
        } = this._getProfileOptions({current: true}, false);
        if (!isTextLookupWorthy(text, language)) { return; }
        if (text.length > maximumSearchLength) {
            text = readCodePointsForward(text, 0, maximumSearchLength);
        }
        try {
            const {tab, created} = await this._getOrCreateSearchPopupWrapper();
            const {id} = tab;
            if (typeof id !== 'number') {
                throw new Error('Tab does not have an id');
            }
            await this._focusTab(tab);
            await this._updateSearchQuery(id, text, !created);
        } catch (e) {
            // NOP
        }
    }

    /**
     * @param {import('log').Events['logGenericError']} params
     */
    _onLogGenericError({error, level, context}) {
        const levelValue = logErrorLevelToNumber(level);
        const currentLogErrorLevel = this._logErrorLevel !== null ? logErrorLevelToNumber(this._logErrorLevel) : 0;
        if (levelValue <= currentLogErrorLevel) { return; }

        this._logErrorLevel = level;
        this._updateBadge();
        reportDiagnostics('runtime-log-generic-error', {
            level,
            contextUrl: (typeof context?.url === 'string' ? context.url : null),
            message: (() => {
                if (error instanceof Error) { return error.message; }
                if (typeof error === 'string') { return error; }
                try {
                    return String(error);
                } catch (_) {
                    return 'unknown';
                }
            })(),
            stack: (
                error instanceof Error &&
                typeof error.stack === 'string' &&
                error.stack.length > 0
            ) ?
                error.stack :
                null,
        });
    }

    // WebExtension event handlers (with prepared checks)

    /**
     * @template {(...args: import('core').SafeAny[]) => void} T
     * @param {T} handler
     * @returns {T}
     */
    _onWebExtensionEventWrapper(handler) {
        return /** @type {T} */ ((...args) => {
            if (this._isPrepared) {
                // This is using SafeAny to just forward the parameters
                // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
                handler(...args);
                return;
            }

            this._prepareCompletePromise.then(
                () => {
                    // This is using SafeAny to just forward the parameters
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
                    handler(...args);
                },
                () => {}, // NOP
            );
        });
    }

    /** @type {import('extension').ChromeRuntimeOnMessageCallback<import('api').ApiMessageAny>} */
    _onMessageWrapper(message, sender, sendResponse) {
        if (this._isPrepared || message?.action === 'getDictionaryMaintenanceStatus') {
            return this._onMessage(message, sender, sendResponse);
        }

        this._prepareCompletePromise.then(
            () => { this._onMessage(message, sender, sendResponse); },
            (error) => {
                try {
                    if (message?.action === 'requestBackendReadySignal') {
                        sendResponse({error: ExtensionError.serialize(toError(error))});
                        return;
                    }
                    sendResponse();
                } catch (_) {
                    // NOP
                }
            },
        );
        return true;
    }

    // WebExtension event handlers

    /**
     * @param {string} command
     */
    _onCommand(command) {
        this._runCommand(command, void 0);
    }

    /**
     * @param {chrome.contextMenus.OnClickData} info
     * @param {chrome.tabs.Tab|undefined} tab
     */
    _onContextMenuClicked(info, tab) {
        if (info.menuItemId !== 'yomitan_lookup' || !info.selectionText || typeof tab?.id !== 'number') { return; }
        const options = this._getProfileOptions({current: true}, false);
        if (!options.general.enableContextMenuScanSelected) { return; }
        this._sendMessageTabIgnoreResponse(tab.id, {action: 'frontendScanSelectedText'}, {frameId: info.frameId ?? 0});
    }

    /**
     * @param {import('api').ApiMessageAny} message
     * @param {chrome.runtime.MessageSender} sender
     * @param {(response?: unknown) => void} callback
     * @returns {boolean}
     */
    _onMessage({action, params}, sender, callback) {
        return invokeApiMapHandler(this._apiMap, action, params, [sender], callback);
    }

    /**
     * @param {MessageEvent<import('api').PmApiMessageAny>} event
     * @returns {boolean}
     */
    _onPmMessage(event) {
        const {action, params} = event.data;
        return invokeApiMapHandler(this._pmApiMap, action, params, [event.ports], () => {});
    }

    /**
     * @param {MessageEvent<import('api').PmApiMessageAny>} event
     */
    _onPmMessageError(event) {
        const error = new ExtensionError('Backend: Error receiving message via postMessage');
        error.data = event;
        log.error(error);
    }

    /**
     * @returns {void}
     * @throws {Error} If the shared worker cannot be constructed.
     */
    _setupSharedWorkerBridge() {
        if (this._sharedWorkerBridge !== null) { return; }
        const sharedWorkerBridge = new SharedWorker(new URL('../comm/shared-worker-bridge.js', import.meta.url), {type: 'module'});
        this._sharedWorkerBridge = sharedWorkerBridge;
        let stage = 'configurePort';
        try {
            sharedWorkerBridge.port.addEventListener('message', (/** @type {MessageEvent} */ e) => {
                if (this._sharedWorkerBridge !== sharedWorkerBridge || e.ports.length !== 1) {
                    for (const port of e.ports) {
                        try {
                            port.close();
                        } catch (_) {
                            // Release every port received by the obsolete or malformed handshake.
                        }
                    }
                    if (this._sharedWorkerBridge === sharedWorkerBridge) {
                        log.error(new Error('Backend bridge connection message must contain exactly one frontend port'));
                    }
                    return;
                }
                // connectToBackend2
                e.ports[0].onmessage = this._onPmMessage.bind(this);
            });
            sharedWorkerBridge.port.addEventListener('messageerror', (/** @type {MessageEvent<import('api').PmApiMessageAny>} */ event) => {
                if (this._sharedWorkerBridge !== sharedWorkerBridge) { return; }
                this._onPmMessageError(event);
                this._resetSharedWorkerBridge(sharedWorkerBridge, 'messageerror', new Error('Shared worker backend bridge message deserialization failed'));
            });
            sharedWorkerBridge.onerror = (event) => {
                const message = typeof event.message === 'string' && event.message.length > 0 ? event.message : 'unknown shared worker failure';
                this._resetSharedWorkerBridge(sharedWorkerBridge, 'error', new Error(message));
            };
            stage = 'start';
            sharedWorkerBridge.port.start();
            stage = 'registerBackendPort';
            sharedWorkerBridge.port.postMessage({action: 'registerBackendPort'});
        } catch (error) {
            this._resetSharedWorkerBridge(
                sharedWorkerBridge,
                stage,
                error instanceof Error ? error : new Error(String(error)),
            );
            throw error;
        }
    }

    /**
     * @param {SharedWorker} sharedWorkerBridge
     * @param {string} stage
     * @param {Error} error
     * @returns {void}
     */
    _resetSharedWorkerBridge(sharedWorkerBridge, stage, error) {
        if (this._sharedWorkerBridge !== sharedWorkerBridge) {
            return;
        }
        this._sharedWorkerBridge = null;
        try {
            sharedWorkerBridge.port.close();
        } catch (_) {
            // Ignore close failures for broken shared worker bridge ports.
        }
        reportDiagnostics('shared-worker-bridge-reset', {
            stage,
            message: error.message,
        });
        log.error(error);
        if (this._sharedWorkerBridgeReconnectScheduled || !this._isWindowBackgroundRuntime()) {
            return;
        }
        this._sharedWorkerBridgeReconnectScheduled = true;
        queueMicrotask(() => {
            try {
                if (this._sharedWorkerBridge === null) {
                    this._setupSharedWorkerBridge();
                }
            } catch (reconnectError) {
                const normalizedError = reconnectError instanceof Error ? reconnectError : new Error(String(reconnectError));
                reportDiagnostics('shared-worker-bridge-reconnect-failed', {
                    message: normalizedError.message,
                });
                log.error(normalizedError);
            } finally {
                this._sharedWorkerBridgeReconnectScheduled = false;
            }
        });
    }

    /**
     * @returns {boolean}
     */
    _isWindowBackgroundRuntime() {
        return typeof self !== 'undefined' && self !== null && self.constructor?.name === 'Window';
    }

    /**
     * @returns {void}
     */
    _ensureSharedWorkerBridge() {
        if (this._sharedWorkerBridge !== null || this._sharedWorkerBridgeReconnectScheduled || !this._isWindowBackgroundRuntime()) {
            return;
        }
        // Retry a missing bridge on later demand, never through a self-scheduling loop.
        this._sharedWorkerBridgeReconnectScheduled = true;
        try {
            this._setupSharedWorkerBridge();
        } finally {
            this._sharedWorkerBridgeReconnectScheduled = false;
        }
    }


    /**
     * @param {chrome.tabs.OnZoomChangeInfo} event
     */
    _onZoomChange({tabId, oldZoomFactor, newZoomFactor}) {
        this._sendMessageTabIgnoreResponse(tabId, {action: 'applicationZoomChanged', params: {oldZoomFactor, newZoomFactor}}, {});
    }

    /**
     * @returns {void}
     */
    _onPermissionsChanged() {
        void this._checkPermissions();
    }

    /**
     * @param {chrome.runtime.InstalledDetails} event
     */
    _onInstalled({reason}) {
        if (reason !== 'install') { return; }
        void this._requestPersistentStorage();
    }

    // Message handlers

    /** @type {import('api').ApiHandler<'applicationReady'>} */
    _onApiApplicationReady(_params, sender) {
        const {tab, frameId} = sender;
        if (!tab || typeof frameId !== 'number') { return; }
        const {id} = tab;
        if (typeof id !== 'number') { return; }
        const key = `${id}:${frameId}`;
        const handlers = this._applicationReadyHandlers.get(key);
        if (typeof handlers === 'undefined') { return; }
        for (const handler of handlers) {
            handler();
        }
        this._applicationReadyHandlers.delete(key);
    }

    /** @type {import('api').ApiHandler<'requestBackendReadySignal'>} */
    _onApiRequestBackendReadySignal(_params, sender) {
        this._ensureSharedWorkerBridge();
        // Tab ID isn't set in background (e.g. browser_action)
        /** @type {import('application').ApiMessage<'applicationBackendReady'>} */
        const data = {action: 'applicationBackendReady'};
        if (typeof sender.tab === 'undefined') {
            this._sendMessageIgnoreResponse(data);
            return false;
        } else {
            const {id} = sender.tab;
            if (typeof id === 'number') {
                this._sendMessageTabIgnoreResponse(id, data, {});
            }
            if (typeof sender.url === 'string' && this._webExtension?.isExtensionUrl(sender.url)) {
                this._sendMessageIgnoreResponse(data);
            }
            return true;
        }
    }

    /** @type {import('api').ApiHandler<'optionsGet'>} */
    _onApiOptionsGet({optionsContext}) {
        return this._getProfileOptions(optionsContext, false);
    }

    /** @type {import('api').ApiHandler<'optionsGetProfile'>} */
    _onApiOptionsGetProfile({optionsContext}) {
        const {id: profileId, options} = this._getProfile(optionsContext, false);
        if (typeof profileId !== 'string' || profileId.length === 0) {
            throw new Error('Search profile identity is unavailable');
        }
        return {profileId, options, ankiConnectionIdentity: this._anki.connectionIdentity};
    }

    /** @type {import('api').ApiHandler<'optionsGetFull'>} */
    _onApiOptionsGetFull() {
        return this._getOptionsFull(false);
    }

    /** @type {import('api').ApiHandler<'optionsGetDictionaryVisibility'>} */
    _onApiOptionsGetDictionaryVisibility() {
        const optionsFull = this._getOptionsFull(false);
        return {
            profiles: optionsFull.profiles.map(({id, options: {dictionaries}}) => ({
                id,
                options: {
                    dictionaries: dictionaries.map(({name, enabled}) => ({name, enabled})),
                },
            })),
        };
    }

    /** @type {import('api').ApiHandler<'kanjiFind'>} */
    async _onApiKanjiFind({text, optionsContext}) {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        const options = this._getProfileOptions(optionsContext, false);
        const {general: {maxResults}} = options;
        const findKanjiOptions = this._getTranslatorFindKanjiOptions(options);
        const dictionaryEntries = await this._translator.findKanji(text, findKanjiOptions);
        dictionaryEntries.splice(maxResults);
        return dictionaryEntries;
    }

    /** @type {import('api').ApiHandler<'termsFind'>} */
    async _onApiTermsFind({text, details, optionsContext}) {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        if (details.waitForLookupWarm === true) {
            await this._awaitDictionaryLookupWarmSettled(2500);
        }
        const options = this._getProfileOptions(optionsContext, false);
        const {general: {resultOutputMode: mode, maxResults}} = options;
        const findTermsOptions = this._getTranslatorFindTermsOptions(mode, details, options);
        const {dictionaryEntries, originalTextLength, dictionaryAvailability, hasExactHeadwordMatchBeforeResponseLimit} = await this._translator.findTerms(mode, text, findTermsOptions, maxResults);
        const hasExactHeadwordMatch = hasExactHeadwordMatchBeforeResponseLimit ?? (
            text.length > 0 &&
            dictionaryEntries.some((entry) => (
                entry.type === 'term' &&
                entry.headwords.some(({term, reading}) => term === text || reading === text)
            ))
        );
        const includeDetailedLookupSnapshot = dictionaryEntries.length === 0 || !hasExactHeadwordMatch;
        reportDiagnosticsLazy('dictionary-lookup-snapshot', () => ({
            text,
            textLength: text.length,
            mode,
            profileIndex: optionsContext.index,
            optionsContext: {
                depth: optionsContext.depth,
                index: optionsContext.index,
                url: optionsContext.url,
            },
            enabledDictionaryMap: [...findTermsOptions.enabledDictionaryMap.entries()].map(([name, value]) => ({
                name,
                index: value.index,
                alias: value.alias,
                allowSecondarySearches: value.allowSecondarySearches,
                partsOfSpeechFilter: value.partsOfSpeechFilter,
                useDeinflections: value.useDeinflections,
            })),
            profileDictionarySettings: options.dictionaries.map(({name, alias, enabled, allowSecondarySearches, partsOfSpeechFilter, useDeinflections}) => ({
                name,
                alias,
                enabled,
                allowSecondarySearches,
                partsOfSpeechFilter,
                useDeinflections,
            })),
            installedDictionaryCount: null,
            installedDictionaryTitles: null,
            hasExactHeadwordMatch,
            resultDictionaryCount: dictionaryEntries.length,
            resultDictionaries: [...new Set(dictionaryEntries.flatMap(
                ({definitions}) => definitions.map(({dictionary}) => dictionary),
            ))],
            resultDictionaryAliases: [...new Set(dictionaryEntries.flatMap(
                ({definitions}) => definitions.map(({dictionaryAlias}) => dictionaryAlias),
            ))],
            debugLookupState: null,
            resultEntries: includeDetailedLookupSnapshot ?
                dictionaryEntries.map((entry) => ({
                    type: entry.type,
                    dictionaryIndex: entry.dictionaryIndex,
                    dictionaryAlias: entry.dictionaryAlias,
                    headwords: entry.headwords.map(({term, reading}) => ({term, reading})),
                    definitions: entry.definitions.map(({dictionary, dictionaryAlias, sequences, isPrimary}) => ({
                        dictionary,
                        dictionaryAlias,
                        sequences,
                        isPrimary,
                    })),
                })) :
                void 0,
        }));
        return {dictionaryEntries, originalTextLength, ...(dictionaryAvailability?.length ? {dictionaryAvailability} : {})};
    }

    /** @type {import('api').ApiHandler<'parseText'>} */
    async _onApiParseText({text, optionsContext, scanLength, useInternalParser, useMecabParser, useAllFrequencyDictionaries}) {
        if (useInternalParser) {
            await this._awaitDictionaryMutationSettled();
            await this._awaitDictionaryRefreshSettled();
        }
        /** @type {import('api').ParseTextResultItem[]} */
        const results = [];

        const [internalResults, mecabResults] = await Promise.all([
            useInternalParser ?
                (Array.isArray(text) ?
                    Promise.all(text.map((t) => this._textParseScanning(t, scanLength, optionsContext, useAllFrequencyDictionaries))) :
                    Promise.all([this._textParseScanning(text, scanLength, optionsContext, useAllFrequencyDictionaries)])) :
                null,
            useMecabParser ?
                (Array.isArray(text) ?
                    Promise.all(text.map((t) => this._textParseMecab(t))) :
                    Promise.all([this._textParseMecab(text)])) :
                null,
        ]);

        if (internalResults !== null) {
            for (const [index, internalResult] of internalResults.entries()) {
                results.push({
                    id: 'scan',
                    source: 'scanning-parser',
                    dictionary: null,
                    index,
                    content: internalResult,
                });
            }
        }
        if (mecabResults !== null) {
            for (const [index, mecabResult] of mecabResults.entries()) {
                for (const [dictionary, content] of mecabResult) {
                    results.push({
                        id: `mecab-${dictionary}`,
                        source: 'mecab',
                        dictionary,
                        index,
                        content,
                    });
                }
            }
        }

        return results;
    }

    /** @type {import('api').ApiHandler<'getAnkiConnectVersion'>} */
    async _onApiGetAnkiConnectVersion() {
        return await this._anki.getVersion();
    }

    /** @type {import('api').ApiHandler<'isAnkiConnected'>} */
    async _onApiIsAnkiConnected() {
        return await this._anki.isConnected();
    }

    /** @type {import('api').ApiHandler<'addAnkiNote'>} */
    async _onApiAddAnkiNote({note, ankiConnectionIdentity}) {
        this._anki.assertConnectionIdentity(ankiConnectionIdentity);
        return await this._anki.addNote(note);
    }

    /** @type {import('api').ApiHandler<'updateAnkiNote'>} */
    async _onApiUpdateAnkiNote({noteWithId, ankiConnectionIdentity}) {
        this._anki.assertConnectionIdentity(ankiConnectionIdentity);
        return await this._anki.updateNoteFields(noteWithId);
    }

    /** @type {import('api').ApiHandler<'getAnkiNotesInfo'>} */
    async _onApiGetAnkiNotesInfo({noteIds, ankiConnectionIdentity}) {
        if (typeof ankiConnectionIdentity !== 'undefined') { this._anki.assertConnectionIdentity(ankiConnectionIdentity); }
        return await this._anki.notesInfo(noteIds);
    }

    /**
     * Removes all fields except the first field from an array of notes
     * @param {import('anki').Note[]} notes
     * @returns {import('anki').Note[]}
     */
    _stripNotesArray(notes) {
        const newNotes = structuredClone(notes);
        for (let i = 0; i < newNotes.length; i++) {
            if (Object.keys(newNotes[i].fields).length === 0) { continue; }
            const [firstField, firstFieldValue] = Object.entries(newNotes[i].fields)[0];
            newNotes[i].fields = {};
            newNotes[i].fields[firstField] = firstFieldValue;
        }
        return newNotes;
    }

    /**
     * @param {import('anki').Note[]} notes
     * @param {import('anki').Note[]} notesStrippedNoDuplicates
     * @returns {Promise<{ note: import('anki').Note, isDuplicate: boolean }[]>}
     */
    async _findDuplicates(notes, notesStrippedNoDuplicates) {
        const canAddNotesWithErrors = await this._anki.canAddNotesWithErrorDetail(notesStrippedNoDuplicates);
        return canAddNotesWithErrors.map((item, i) => ({
            note: notes[i],
            isDuplicate: item.error === null ?
                false :
                item.error.includes('cannot create note because it is a duplicate'),
        }));
    }

    /**
     * @param {import('anki').Note[]} notes
     * @param {import('anki').Note[]} notesStrippedNoDuplicates
     * @param {import('anki').Note[]} notesStrippedDuplicates
     * @returns {Promise<{ note: import('anki').Note, isDuplicate: boolean }[]>}
     */
    async _findDuplicatesFallback(notes, notesStrippedNoDuplicates, notesStrippedDuplicates) {
        const [withDuplicatesAllowed, noDuplicatesAllowed] = await Promise.all([
            this._anki.canAddNotes(notesStrippedDuplicates),
            this._anki.canAddNotes(notesStrippedNoDuplicates),
        ]);

        return withDuplicatesAllowed.map((item, i) => ({
            note: notes[i],
            isDuplicate: item !== noDuplicatesAllowed[i],
        }));
    }

    /**
     * @param {import('anki').Note[]} notes
     * @returns {Promise<import('backend').CanAddResults>}
     */
    async partitionAddibleNotes(notes) {
        const assertCurrent = createAnkiConnectionGuard(() => this._anki);
        // strip all fields except the first from notes before dupe checking
        // minimizes the amount of data being sent and reduce network latency and AnkiConnect latency
        const strippedNotes = this._stripNotesArray(notes);

        // `allowDuplicate` is on for all notes by default, so we temporarily set it to false
        // to check which notes are duplicates.
        const notesNoDuplicatesAllowed = strippedNotes.map((note) => ({...note, options: {...note.options, allowDuplicate: false}}));

        let result;
        try {
            result = await this._findDuplicates(notes, notesNoDuplicatesAllowed);
        } catch (e) {
            // User has older anki-connect that does not support canAddNotesWithErrorDetail
            assertCurrent();
            if (!(e instanceof ExtensionError && e.message.includes('Anki error: unsupported action'))) { throw e; }
            result = await this._findDuplicatesFallback(notes, notesNoDuplicatesAllowed, strippedNotes);
        }
        assertCurrent();
        return result;
    }

    /** @type {import('api').ApiHandler<'getAnkiNoteInfo'>} */
    async _onApiGetAnkiNoteInfo({notes, fetchAdditionalInfo}) {
        const assertCurrent = createAnkiConnectionGuard(() => this._anki);
        const canAddArray = await this.partitionAddibleNotes(notes);
        assertCurrent();

        /** @type {import('anki').NoteInfoWrapper[]} */
        const results = [];

        /** @type {import('anki').Note[]} */
        const duplicateNotes = [];

        /** @type {number[]} */
        const originalIndices = [];

        for (let i = 0; i < canAddArray.length; i++) {
            if (canAddArray[i].isDuplicate) {
                duplicateNotes.push(canAddArray[i].note);
                // Keep original indices to locate duplicate inside `duplicateNoteIds`
                originalIndices.push(i);
            }
        }

        const duplicateNoteIds =
            duplicateNotes.length > 0 ?
                await this._anki.findNoteIds(duplicateNotes) :
                [];
        assertCurrent();

        for (let i = 0; i < canAddArray.length; ++i) {
            const {note, isDuplicate} = canAddArray[i];

            const valid = isNoteDataValid(note);

            const noteIds = isDuplicate ? duplicateNoteIds[originalIndices.indexOf(i)] : null;
            let noteInfos = null;
            if (fetchAdditionalInfo && noteIds !== null && noteIds.length > 0) {
                noteInfos = await this._notesCardsInfo(noteIds);
                assertCurrent();
            }

            const info = {
                canAdd: valid,
                valid,
                isDuplicate,
                noteIds: noteIds?.length === 0 ? [INVALID_NOTE_ID] : noteIds,
                noteInfos,
            };

            results.push(info);
        }

        return results;
    }

    /**
     * @param {number[]} noteIds
     * @returns {Promise<(?import('anki').NoteInfo)[]>}
     */
    async _notesCardsInfo(noteIds) {
        const assertCurrent = createAnkiConnectionGuard(() => this._anki);
        const notesInfo = await this._anki.notesInfo(noteIds);
        assertCurrent();
        /** @type {number[]} */
        // @ts-expect-error - ts is not smart enough to realize that filtering !!x removes null and undefined
        const cardIds = notesInfo.flatMap((x) => x?.cards).filter((x) => !!x);
        const cardsInfo = await this._anki.cardsInfo(cardIds);
        assertCurrent();
        /** @type {Map<number, import('anki').CardInfo[]>} */
        const cardsInfoByNoteId = new Map();
        for (const cardInfo of cardsInfo) {
            if (cardInfo === null) { continue; }
            let noteCardsInfo = cardsInfoByNoteId.get(cardInfo.noteId);
            if (noteCardsInfo === void 0) {
                noteCardsInfo = [];
                cardsInfoByNoteId.set(cardInfo.noteId, noteCardsInfo);
            }
            noteCardsInfo.push(cardInfo);
        }
        for (const noteInfo of notesInfo) {
            if (noteInfo === null) { continue; }
            const noteCardsInfo = cardsInfoByNoteId.get(noteInfo.noteId);
            if (noteCardsInfo !== void 0) {
                noteInfo.cardsInfo.push(...noteCardsInfo);
            }
        }
        return notesInfo;
    }

    /** @type {import('api').ApiHandler<'injectAnkiNoteMedia'>} */
    async _onApiInjectAnkiNoteMedia({timestamp, definitionDetails, audioDetails, screenshotDetails, clipboardDetails, dictionaryMediaDetails, ankiConnectionIdentity, ankiConnectionConfiguration}) {
        /** @type {AnkiConnect|null} */
        let configuredAnki = null;
        if (typeof ankiConnectionConfiguration !== 'undefined') {
            if (typeof ankiConnectionIdentity !== 'undefined') { throw new Error('Anki media cannot use two destinations'); }
            // Batch generation can edit a different profile from the default.
            // Its media must use the same captured client configuration as its notes.
            configuredAnki = new AnkiConnect();
            configuredAnki.server = ankiConnectionConfiguration.server;
            configuredAnki.enabled = ankiConnectionConfiguration.enabled;
            configuredAnki.apiKey = ankiConnectionConfiguration.apiKey;
        }
        const getConnection = () => configuredAnki ?? this._anki;
        const identity = ankiConnectionIdentity ?? getConnection().connectionIdentity;
        getConnection().assertConnectionIdentity(identity);
        // Media acquisition can outlive a profile change. Each delayed write
        // must still belong to the connection that accepted this operation.
        /** @type {Pick<AnkiConnect, 'storeMediaFile'>} */
        const mediaClient = {
            storeMediaFile: (fileName, content) => {
                const connection = getConnection();
                connection.assertConnectionIdentity(identity);
                return connection.storeMediaFile(fileName, content);
            },
        };
        const result = await this._injectAnkNoteMedia(
            mediaClient,
            timestamp,
            definitionDetails,
            audioDetails,
            screenshotDetails,
            clipboardDetails,
            dictionaryMediaDetails,
        );
        getConnection().assertConnectionIdentity(identity);
        return result;
    }

    /** @type {import('api').ApiHandler<'viewNotes'>} */
    async _onApiViewNotes({noteIds, mode, allowFallback}) {
        const assertCurrent = createAnkiConnectionGuard(() => this._anki);
        if (noteIds.length === 1 && mode === 'edit') {
            try {
                await this._anki.guiEditNote(noteIds[0]);
                assertCurrent();
                return 'edit';
            } catch (e) {
                assertCurrent();
                if (!(e instanceof Error && this._anki.isErrorUnsupportedAction(e))) {
                    throw e;
                } else if (!allowFallback) {
                    throw new Error('Mode not supported');
                }
            }
        }
        await this._anki.guiBrowseNotes(noteIds);
        assertCurrent();
        return 'browse';
    }

    /** @type {import('api').ApiHandler<'suspendAnkiCardsForNote'>} */
    async _onApiSuspendAnkiCardsForNote({noteId, ankiConnectionIdentity}) {
        this._anki.assertConnectionIdentity(ankiConnectionIdentity);
        const cardIds = await this._anki.findCardsForNote(noteId);
        this._anki.assertConnectionIdentity(ankiConnectionIdentity);
        const count = cardIds.length;
        if (count > 0) {
            const okay = await this._anki.suspendCards(cardIds);
            if (!okay) { return 0; }
        }
        return count;
    }

    /** @type {import('api').ApiHandler<'commandExec'>} */
    _onApiCommandExec({command, params}) {
        return this._runCommand(command, params);
    }

    /** @type {import('api').ApiHandler<'getTermAudioInfoList'>} */
    async _onApiGetTermAudioInfoList({source, term, reading, languageSummary}) {
        return await this._audioDownloader.getTermAudioInfoList(source, term, reading, languageSummary);
    }

    /** @type {import('api').ApiHandler<'sendMessageToFrame'>} */
    _onApiSendMessageToFrame({frameId: targetFrameId, message}, sender) {
        if (!sender) { return false; }
        const {tab} = sender;
        if (!tab) { return false; }
        const {id} = tab;
        if (typeof id !== 'number') { return false; }
        const {frameId} = sender;
        /** @type {import('application').ApiMessageAny} */
        const message2 = {...message, frameId};
        this._sendMessageTabIgnoreResponse(id, message2, {frameId: targetFrameId});
        return true;
    }

    /** @type {import('api').ApiHandler<'broadcastTab'>} */
    _onApiBroadcastTab({message}, sender) {
        if (!sender) { return false; }
        const {tab} = sender;
        if (!tab) { return false; }
        const {id} = tab;
        if (typeof id !== 'number') { return false; }
        const {frameId} = sender;
        /** @type {import('application').ApiMessageAny} */
        const message2 = {...message, frameId};
        this._sendMessageTabIgnoreResponse(id, message2, {});
        return true;
    }

    /** @type {import('api').ApiHandler<'frameInformationGet'>} */
    _onApiFrameInformationGet(_params, sender) {
        const tab = sender.tab;
        const tabId = tab ? tab.id : void 0;
        const frameId = sender.frameId;
        return {
            tabId: typeof tabId === 'number' ? tabId : null,
            frameId: typeof frameId === 'number' ? frameId : null,
        };
    }

    /** @type {import('api').ApiHandler<'injectStylesheet'>} */
    async _onApiInjectStylesheet({type, value}, sender) {
        const {frameId, tab} = sender;
        if (typeof tab !== 'object' || tab === null || typeof tab.id !== 'number') { throw new Error('Invalid tab'); }
        return await injectStylesheet(type, value, tab.id, frameId, false);
    }

    /** @type {import('api').ApiHandler<'getStylesheetContent'>} */
    async _onApiGetStylesheetContent({url}) {
        if (!url.startsWith('/') || url.startsWith('//') || !url.endsWith('.css')) {
            throw new Error('Invalid URL');
        }
        return await fetchText(url);
    }

    /** @type {import('api').ApiHandler<'getEnvironmentInfo'>} */
    _onApiGetEnvironmentInfo() {
        return this._environment.getInfo();
    }

    /** @type {import('api').ApiHandler<'clipboardGet'>} */
    async _onApiClipboardGet() {
        return this._clipboardReader.getText(false);
    }

    /** @type {import('api').ApiHandler<'getZoom'>} */
    _onApiGetZoom(_params, sender) {
        return new Promise((resolve, reject) => {
            if (!sender || !sender.tab) {
                reject(new Error('Invalid tab'));
                return;
            }

            const tabId = sender.tab.id;
            if (!(
                typeof tabId === 'number' &&
                chrome.tabs !== null &&
                typeof chrome.tabs === 'object' &&
                typeof chrome.tabs.getZoom === 'function'
            )) {
                // Not supported
                resolve({zoomFactor: 1});
                return;
            }
            chrome.tabs.getZoom(tabId, (zoomFactor) => {
                const e = chrome.runtime.lastError;
                if (e) {
                    reject(new Error(e.message));
                } else {
                    resolve({zoomFactor});
                }
            });
        });
    }

    /** @type {import('api').ApiHandler<'getDefaultAnkiFieldTemplates'>} */
    _onApiGetDefaultAnkiFieldTemplates() {
        return /** @type {string} */ (this._defaultAnkiFieldTemplates);
    }

    /** @type {import('api').ApiHandler<'getDictionaryInfo'>} */
    async _onApiGetDictionaryInfo() {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        try {
            await this._ensureDictionaryDatabaseReady();
            return await this._dictionaryDatabase.getDictionaryInfo();
        } catch (error) {
            if (isDictionaryImportBusyError(error)) { throw error; }
            throw createDictionaryStorageUnavailableError(error);
        }
    }

    /** @type {import('api').ApiHandler<'getDictionaryMaintenanceStatus'>} */
    async _onApiGetDictionaryMaintenanceStatus({dictionaryTitle, expectedGenerationId}, sender) {
        if (sender.id !== chrome.runtime.id || sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('settings.html')) {
            throw new Error('Dictionary maintenance status is available only from extension settings');
        }
        if (typeof dictionaryTitle !== 'string' || dictionaryTitle.length === 0 ||
        (typeof expectedGenerationId !== 'undefined' && (typeof expectedGenerationId !== 'string' || expectedGenerationId.length === 0))) {
            throw new TypeError('Invalid dictionary maintenance status target');
        }

        const maintenanceRevision = this._dictionaryMaintenanceRevision;
        const optimizationRevision = this._termContentOptimizationRevision;
        const backendPendingBefore = this._hasPendingDictionaryMaintenance();
        /** @type {import('offscreen').ApiReturn<'getDictionaryMaintenanceStatusOffscreen'>} */
        let status = {dictionaryTitle, generationId: null, strategyVersion: null, phase: null, indexReady: false, workerPending: true, lookupWarmError: null};
        const runtime = this._offscreen ?? this._localDictionaryRuntime;
        if (runtime !== null && this._termContentOptimizationReady) {
            /** @type {import('offscreen').ApiMessage<'getDictionaryMaintenanceStatusOffscreen'>} */
            const message = {
                action: 'getDictionaryMaintenanceStatusOffscreen',
                params: {dictionaryTitle, expectedGenerationId, optimizationSessionId: this._termContentOptimizationSessionId, optimizationRevision},
            };
            try {
                const messageRuntime = /** @type {{sendMessagePromise: (message: import('offscreen').ApiMessage<'getDictionaryMaintenanceStatusOffscreen'>) => Promise<import('offscreen').ApiReturn<'getDictionaryMaintenanceStatusOffscreen'>>}} */ (/** @type {unknown} */ (runtime));
                const observed = /** @type {unknown} */ (await messageRuntime.sendMessagePromise(message));
                if (typeof observed === 'object' && observed !== null && 'dictionaryTitle' in observed && observed.dictionaryTitle === dictionaryTitle) {
                    status = /** @type {import('offscreen').ApiReturn<'getDictionaryMaintenanceStatusOffscreen'>} */ (observed);
                }
            } catch (_) {
                // Foreground activity owns runtime recovery. An unavailable runtime
                // supplies no evidence that the requested dictionary has settled.
            }
        }
        const backendPendingAfter = this._hasPendingDictionaryMaintenance();
        const backendPending = backendPendingBefore || backendPendingAfter ||
        maintenanceRevision !== this._dictionaryMaintenanceRevision || optimizationRevision !== this._termContentOptimizationRevision;
        return {...status, backendPending};
    }

    /** @returns {boolean} */
    _hasPendingDictionaryMaintenance() {
        return !this._isPrepared || !this._termContentOptimizationReady ||
        this._dictionaryImportModeActive || this._setDictionaryImportModePromise !== null ||
        this._termContentOptimizationHolds.size > 0 ||
        this._dictionaryDatabasePreparePromise !== null || this._dictionaryMutationPromise !== null ||
        this._dictionaryRefreshActiveCount > 0 || this._dictionaryRefreshPromise !== null || this._dictionaryRefreshQueued ||
        this._dictionaryRefreshRetryTimer !== null || this._deferredDictionaryRefreshDuringImport ||
        this._pendingDatabaseUpdatedNotifications.length > 0 ||
        this._dictionaryCacheInvalidationGeneration > this._dictionaryCacheInvalidationCompletedGeneration ||
        this._dictionaryLookupWarmPromise !== null || this._dictionaryLookupWarmQueuedReason !== null ||
        this._dictionaryLookupWarmDelayTimer !== null;
    }

    /** @type {import('api').ApiHandler<'deleteDictionaryByTitle'>} */
    async _onApiDeleteDictionaryByTitle({dictionaryTitle, expectedGenerationId}) {
        this._dictionaryImportPublishedSummaries?.clear();
        await this._runDictionaryMutation(async () => {
            this._dictionaryImportPublishedSummaries?.clear();
            await this._ensureDictionaryDatabaseReady();
            await this._dictionaryDatabase.deleteDictionary(dictionaryTitle, 1000, () => {}, expectedGenerationId);
            await this._refreshDictionaryDatabaseAfterCommittedMutation('delete');
        });
    }

    /**
     * @param {import('api').ApiParams<'replaceDictionaryTitle'>} params
     */
    async _onApiReplaceDictionaryTitle({fromDictionaryTitle, toDictionaryTitle, summary, replacedDictionaryTitle, expectedGenerationId}) {
        this._dictionaryImportPublishedSummaries?.clear();
        await this._runDictionaryMutation(async () => {
            this._dictionaryImportPublishedSummaries?.clear();
            await this._ensureDictionaryDatabaseReady();
            await this._dictionaryDatabase.replaceDictionaryTitle(
                fromDictionaryTitle,
                toDictionaryTitle,
                (typeof summary === 'object' && summary !== null && !Array.isArray(summary)) ? summary : null,
                typeof replacedDictionaryTitle === 'string' ? replacedDictionaryTitle : null,
                expectedGenerationId,
            );
            await this._refreshDictionaryDatabaseAfterCommittedMutation('edit');
        });
    }

    /**
     * The mutation has already committed. Retain refresh/invalidation recovery
     * even if the caller never reaches its page-side database-updated request.
     * Retrying this recovery must not repeat deletion or title replacement.
     * @param {'delete'|'edit'} cause
     * @returns {Promise<void>}
     */
    async _refreshDictionaryDatabaseAfterCommittedMutation(cause) {
        this._clearTextParseCache();
        try {
            await this._refreshDictionaryDatabaseAfterUpdate();
        } catch (error) {
            this._dictionaryCacheInvalidationGeneration = (this._dictionaryCacheInvalidationGeneration ?? 0) + 1;
            this._deferredDictionaryRefreshDuringImport = true;
            this._queueDeferredDatabaseUpdatedNotification('dictionary', cause);
            this._scheduleDictionaryRefreshRetry('committed-mutation-refresh-failed');
            reportDiagnostics('dictionary-committed-mutation-refresh-failed', {
                cause,
                pendingNotificationCount: this._pendingDatabaseUpdatedNotifications.length,
                error: toError(error).message,
            });
            // Preserve the committed mutation's acknowledgement so the caller
            // can finish settings migration instead of retrying the mutation.
        }
    }

    /** @type {import('api').ApiHandler<'getDictionaryCounts'>} */
    async _onApiGetDictionaryCounts({dictionaryNames, getTotal}) {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        return await this._dictionaryDatabase.getDictionaryCounts(dictionaryNames, getTotal);
    }

    /** @type {import('api').ApiHandler<'getDictionaryTermProbe'>} */
    async _onApiGetDictionaryTermProbe({dictionaryTitle}) {
        const normalizedTitle = typeof dictionaryTitle === 'string' ? dictionaryTitle : '';
        if (normalizedTitle.length === 0) { return null; }
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        return await this._dictionaryDatabase.getDictionaryTermProbe(normalizedTitle);
    }

    /** @type {import('api').ApiHandler<'verifyDictionaryVisibility'>} */
    async _onApiVerifyDictionaryVisibility({dictionaryTitle, requireEnabledForActiveProfile}) {
        return await this._verifyDictionaryVisibilityInternal(dictionaryTitle, requireEnabledForActiveProfile);
    }

    /**
     * @param {{text: string, dictionaryNames: string[]}} params
     * @returns {Promise<unknown>}
     */
    async _onApiDebugDictionaryLookupState({text, dictionaryNames}) {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        return await this._debugDictionaryLookupState(
            typeof text === 'string' ? text : '',
            Array.isArray(dictionaryNames) ? dictionaryNames : [],
        );
    }

    /**
     * @param {string} text
     * @param {string[]} dictionaryNames
     * @returns {Promise<unknown>}
     */
    async _debugDictionaryLookupState(text, dictionaryNames) {
        if (this._offscreen !== null) {
            const [localState, offscreenState] = await Promise.all([
                this._debugDictionaryLookupStateLocal(
                    text,
                    dictionaryNames,
                ),
                this._offscreen.sendMessagePromise({
                    action: 'debugDictionaryLookupStateOffscreen',
                    params: {text, dictionaryNames},
                }),
            ]);
            return {
                ok: Boolean((/** @type {{ok?: unknown}|null|undefined} */ (localState))?.ok) && Boolean((/** @type {{ok?: unknown}|null|undefined} */ (offscreenState))?.ok),
                text,
                dictionaryNames,
                localState,
                offscreenState,
            };
        }
        if (this._localDictionaryRuntime !== null) {
            const [localState, workerState] = await Promise.all([
                this._debugDictionaryLookupStateLocal(
                    text,
                    dictionaryNames,
                ),
                this._localDictionaryRuntime.sendMessagePromise({
                    action: 'debugDictionaryLookupStateOffscreen',
                    params: {text, dictionaryNames},
                }),
            ]);
            return {
                ok: Boolean((/** @type {{ok?: unknown}|null|undefined} */ (localState))?.ok) && Boolean((/** @type {{ok?: unknown}|null|undefined} */ (workerState))?.ok),
                text,
                dictionaryNames,
                localState,
                workerState,
            };
        }
        return await this._debugDictionaryLookupStateLocal(text, dictionaryNames);
    }

    /**
     * @returns {Promise<unknown>}
     */
    async _onApiDebugDictionaryStorageState() {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        const usesFallbackStorageValue = /** @type {unknown} */ (Reflect.get(this._dictionaryDatabase, 'usesFallbackStorage'));
        const getOpenStorageDiagnosticsValue = /** @type {unknown} */ (Reflect.get(this._dictionaryDatabase, 'getOpenStorageDiagnostics'));
        const rowsMethod = /** @type {unknown} */ (Reflect.get(this._dictionaryDatabase, 'debugGetDictionaryRows'));
        const dictionaryRows = (typeof rowsMethod === 'function') ?
            await /** @type {() => Promise<unknown>} */ (rowsMethod).call(this._dictionaryDatabase) :
            null;
        const offscreenDictionaryRows = (this._offscreen !== null) ?
(() => this._offscreen.sendMessagePromise({
    action: 'debugDictionaryStorageStateOffscreen',
}))() :
null;
        const offscreenDictionaryRowsResult = (offscreenDictionaryRows !== null) ? await offscreenDictionaryRows : null;
        const usesFallbackStorage = typeof usesFallbackStorageValue === 'function' ?
            /** @type {() => boolean} */ (usesFallbackStorageValue).call(this._dictionaryDatabase) :
            null;
        const openStorageDiagnostics = typeof getOpenStorageDiagnosticsValue === 'function' ?
            /** @type {() => unknown} */ (getOpenStorageDiagnosticsValue).call(this._dictionaryDatabase) :
            null;
        return {
            usesFallbackStorage: typeof usesFallbackStorage === 'boolean' ? usesFallbackStorage : null,
            openStorageDiagnostics: (
                typeof openStorageDiagnostics === 'object' &&
                openStorageDiagnostics !== null &&
                !Array.isArray(openStorageDiagnostics)
            ) ?
openStorageDiagnostics :
null,
            startupDiagnosticsSnapshot: this._startupDiagnosticsSnapshot,
            lastDictionaryUrlImportDebug: this._lastDictionaryUrlImportDebug,
            dictionaryRows: Array.isArray(dictionaryRows) ? dictionaryRows : [],
            offscreenDictionaryRows: Array.isArray(offscreenDictionaryRowsResult?.dictionaryRows) ? offscreenDictionaryRowsResult.dictionaryRows : [],
            offscreenLastReplaceDictionaryTitleDebug: (
                offscreenDictionaryRowsResult !== null &&
                typeof offscreenDictionaryRowsResult === 'object' &&
                !Array.isArray(offscreenDictionaryRowsResult)
            ) ?
(offscreenDictionaryRowsResult.lastReplaceDictionaryTitleDebug ?? null) :
null,
            offscreenStartupCleanupIncompleteImportsSummary: (
                offscreenDictionaryRowsResult !== null &&
                typeof offscreenDictionaryRowsResult === 'object' &&
                !Array.isArray(offscreenDictionaryRowsResult)
            ) ?
(offscreenDictionaryRowsResult.startupCleanupIncompleteImportsSummary ?? null) :
null,
            offscreenStartupCleanupMissingTermRecordShardsSummary: (
                offscreenDictionaryRowsResult !== null &&
                typeof offscreenDictionaryRowsResult === 'object' &&
                !Array.isArray(offscreenDictionaryRowsResult)
            ) ?
(offscreenDictionaryRowsResult.startupCleanupMissingTermRecordShardsSummary ?? null) :
null,
            offscreenTermRecordShardFileNames: (
                offscreenDictionaryRowsResult !== null &&
                typeof offscreenDictionaryRowsResult === 'object' &&
                !Array.isArray(offscreenDictionaryRowsResult) &&
                Array.isArray(offscreenDictionaryRowsResult.termRecordShardFileNames)
            ) ?
offscreenDictionaryRowsResult.termRecordShardFileNames :
[],
        };
    }

    /**
     * @returns {Promise<void>}
     */
    async _awaitDictionaryRefreshSettled() {
        while (true) {
            const importModePromise = this._setDictionaryImportModePromise;
            if (typeof importModePromise !== 'undefined' && importModePromise !== null) {
                try {
                    await importModePromise;
                } catch (_) {
                    // NOP
                }
                continue;
            }
            const promise = this._dictionaryRefreshPromise;
            if (typeof promise === 'undefined' || promise === null) {
                await this._flushPendingDictionaryRefreshBeforeLookup();
                return;
            }
            try {
                await promise;
            } catch (_) {
                // NOP
            }
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _flushPendingDictionaryRefreshBeforeLookup() {
        if (
            this._dictionaryImportModeActive ||
            this._setDictionaryImportModePromise !== null ||
            !(
                this._deferredDictionaryRefreshDuringImport ||
                this._pendingDatabaseUpdatedNotifications.length > 0
            )
        ) {
            return;
        }
        try {
            await this._setDictionaryImportMode(false);
        } catch (error) {
            this._scheduleDictionaryRefreshRetry('lookup-pending-refresh-failed');
            reportDiagnostics('dictionary-refresh-before-lookup-failed', {
                pendingNotificationCount: this._pendingDatabaseUpdatedNotifications.length,
                error: `${error}`,
            });
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _awaitDictionaryMutationSettled() {
        while (true) {
            const promise = this._dictionaryMutationPromise;
            if (typeof promise === 'undefined' || promise === null) { return; }
            try {
                await promise;
            } catch (_) {
                // NOP
            }
        }
    }

    /**
     * @param {number} timeoutMs
     * @returns {Promise<void>}
     */
    async _awaitDictionaryLookupWarmSettled(timeoutMs = 0) {
        while (true) {
            const promise = this._dictionaryLookupWarmPromise;
            if (typeof promise === 'undefined' || promise === null) { return; }
            try {
                if (timeoutMs > 0) {
                    const result = await Promise.race([
                        promise.then(() => true, () => true),
                        promiseTimeout(timeoutMs).then(() => false),
                    ]);
                    if (!result && this._dictionaryLookupWarmPromise === promise) {
                        reportDiagnostics('dictionary-lookup-cache-warm-awaited-timeout', {timeoutMs});
                        return;
                    }
                } else {
                    await promise;
                }
            } catch (_) {
                // Lookup correctness must not depend on best-effort warmup.
            }
        }
    }

    /**
     * @param {() => Promise<void>} task
     * @returns {Promise<void>}
     */
    async _runDictionaryMutation(task) {
        this._dictionaryMaintenanceRevision = (this._dictionaryMaintenanceRevision ?? 0) + 1;
        const previousPromise = this._dictionaryMutationPromise;
        // Publish the tail before caller code can synchronously re-enter this queue.
        const mutationPromise = Promise.resolve().then(async () => {
            if (previousPromise !== null) {
                try {
                    await previousPromise;
                } catch (_) {
                    // A prior failed mutation must not poison later queued mutations.
                }
            }
            await task();
        });
        this._dictionaryMutationPromise = mutationPromise;
        try {
            await mutationPromise;
        } finally {
            if (this._dictionaryMutationPromise === mutationPromise) {
                this._dictionaryMutationPromise = null;
            }
        }
    }

    /** @type {import('api').ApiHandler<'downloadDictionaryArchive'>} */
    async _onApiDownloadDictionaryArchive({url}) {
        const normalizedUrl = typeof url === 'string' ? url.trim() : '';
        if (normalizedUrl.length === 0) {
            throw new Error('Dictionary archive download URL is required');
        }
        const downloadTimeoutMs = 120_000;
        const abortController = new AbortController();
        const timeoutId = globalThis.setTimeout(() => {
            abortController.abort(new Error(`Timed out fetching dictionary archive after ${String(downloadTimeoutMs)}ms: ${normalizedUrl}`));
        }, downloadTimeoutMs);
        try {
            const response = await fetch(normalizedUrl, {
                method: 'GET',
                cache: 'no-store',
                credentials: 'omit',
                redirect: 'follow',
                referrerPolicy: 'no-referrer',
                signal: abortController.signal,
            });
            if (!response.ok) {
                // Reject promptly, but do not leave an unread error-body download running.
                void response.body?.cancel().catch(() => {});
                throw new Error(`Failed to fetch dictionary archive: ${normalizedUrl} (status=${String(response.status)})`);
            }
            const content = await RequestBuilder.readFetchResponseArrayBuffer(response, null);
            return {
                contentBase64: arrayBufferToBase64(content),
                fileName: getDictionaryArchiveFileName(normalizedUrl, response.headers.get('Content-Disposition') || ''),
                contentType: response.headers.get('Content-Type'),
            };
        } catch (error) {
            const abortReason = /** @type {unknown} */ (abortController.signal.reason);
            if (abortController.signal.aborted && abortReason instanceof Error) {
                throw abortReason;
            }
            throw toError(error);
        } finally {
            globalThis.clearTimeout(timeoutId);
        }
    }

    /** @type {import('api').ApiHandler<'setDictionaryImportMode'>} */
    async _onApiSetDictionaryImportMode({active, ownerId, frontendPending, databaseUpdated}) {
        await this._setDictionaryImportMode(active, ownerId, frontendPending, databaseUpdated);
        return void 0;
    }

    /**
     * A failed response is not proof of rollback. Query once after losing the
     * relay; unresolved work remains fenced until authoritative reconciliation
     * or explicit session release. Never replay the mutation to obtain a result.
     * @param {string} operationId
     */
    _reconcileOwnedDictionaryImport(operationId) {
        const operation = this._ownedDictionaryImports?.get(operationId);
        if (!operation || operation.completed || operation.reconciliationPending) { return; }
        operation.reconciliationPending = true;
        void Promise.resolve(this._onApiGetDictionaryImportOperationStatus({operationId}, {})).catch((error) => {
            reportDiagnostics('dictionary-import-owner-reconciliation-failed', {operationId, error: toError(error).message});
        }).finally(() => {
            operation.reconciliationPending = false;
            this._retireOwnedDictionaryImport(operationId, operation);
        });
    }

    /** @type {import('api').ApiHandler<'getDictionaryImportOperationStatus'>} */
    async _onApiGetDictionaryImportOperationStatus({operationId, workerGeneration}) {
        const operation = this._ownedDictionaryImports?.get(operationId);
        /** @type {import('offscreen').ApiMessage<'cancelDictionaryImportOffscreen'>} */
        const message = {action: 'cancelDictionaryImportOffscreen', params: {operationId, workerGeneration, lookupOnly: true}};
        /** @type {import('offscreen').ImportOperationStatus} */
        let status;
        if (this._offscreen !== null) {
            status = /** @type {import('offscreen').ImportOperationStatus} */ (await this._offscreen.sendMessagePromise(message));
        } else if (this._localDictionaryRuntime !== null) {
            status = await this._localDictionaryRuntime.sendMessagePromise(message);
        } else {
            return {operationId, workerGeneration: '', state: 'unknown'};
        }
        if (
            operation && !operation.completed && this._ownedDictionaryImports.get(operationId) === operation &&
            status?.operationId === operationId && ['completed', 'failed', 'cancelled'].includes(status.state) &&
            status.outcome?.status !== 'unknown'
        ) {
            operation.responseReconcile?.(status);
            await this._completeOwnedDictionaryImport(operationId, operation, status.published === true || status.outcome?.status === 'published');
        }
        return status;
    }

    /** @type {import('api').ApiHandler<'purgeDatabase'>} */
    async _onApiPurgeDatabase() {
        this._dictionaryImportPublishedSummaries?.clear();
        await this._runDictionaryMutation(async () => {
            // Explicit reset must remain available after a failed database
            // reopen. The database owner serializes and performs the purge once.
            // Only a worker-returned unknown outcome can be superseded here.
            // Downloads, live relays, and transport uncertainty may still own work.
            const terminalUnknownOperations = [...(this._ownedDictionaryImports ?? [])].filter(([, operation]) => operation.terminalOutcomeUnknown);
            this._dictionaryImportPublishedSummaries?.clear();
            await this._dictionaryDatabase.purge();
            await this._retirePurgedOrphanedDictionaryImports(terminalUnknownOperations);
            await this._triggerDatabaseUpdated('dictionary', 'purge');
        });
    }

    /**
     * A successful explicit reset supersedes earlier terminal storage uncertainty,
     * without inventing publication/rollback or ending a connected import session.
     * @param {[string, OwnedDictionaryImportOperation][]} operations
     * @returns {Promise<void>}
     */
    async _retirePurgedOrphanedDictionaryImports(operations) {
        /** @type {Set<string>} */
        const ownerIds = new Set();
        for (const [operationId, operation] of operations) {
            if (
                this._ownedDictionaryImports.get(operationId) !== operation || !operation.settled ||
                !operation.terminalOutcomeUnknown || !this._orphanedDictionaryImportOwners?.has(operation.ownerId) ||
                this._dictionaryImportOwnerConnections?.has(operation.ownerId)
            ) { continue; }
            this._ownedDictionaryImports.delete(operationId);
            ownerIds.add(operation.ownerId);
        }
        for (const ownerId of ownerIds) {
            await this._releaseOrphanedDictionaryImportOwner(ownerId);
        }
    }

    /** @type {import('api').ApiHandler<'getMedia'>} */
    async _onApiGetMedia({targets}) {
        return await this._getNormalizedDictionaryDatabaseMedia(targets);
    }

    /** @type {import('api').ApiHandler<'logGenericErrorBackend'>} */
    _onApiLogGenericErrorBackend({error, level, context}) {
        log.logGenericError(ExtensionError.deserialize(error), level, context);
    }

    /** @type {import('api').ApiHandler<'logIndicatorClear'>} */
    _onApiLogIndicatorClear() {
        if (this._logErrorLevel === null) { return; }
        this._logErrorLevel = null;
        this._updateBadge();
    }

    /** @type {import('api').ApiHandler<'modifySettings'>} */
    _onApiModifySettings({targets, source}) {
        return this._modifySettings(targets, source);
    }

    /** @type {import('api').ApiHandler<'getSettings'>} */
    _onApiGetSettings({targets}) {
        const results = [];
        for (const target of targets) {
            try {
                const result = this._getSetting(target);
                results.push({result: clone(result)});
            } catch (e) {
                results.push({error: ExtensionError.serialize(e)});
            }
        }
        return results;
    }

    /** @type {import('api').ApiHandler<'setAllSettings'>} */
    async _onApiSetAllSettings({value, source}) {
        await this._runOptionsMutation(async () => {
            this._optionsUtil.validate(value);
            const previousEnabledDictionaries = this._getCurrentProfileEnabledDictionaryNames(this._options);
            // Do not expose the replacement to read APIs before persistence.
            await this._saveOptions(source, clone(value));
            const nextEnabledDictionaries = this._getCurrentProfileEnabledDictionaryNames(this._options);
            if (!this._areStringArraysEqual(previousEnabledDictionaries, nextEnabledDictionaries)) {
                this._warmEnabledDictionaryLookupCaches('settings-enabled-dictionaries-changed');
            }
        });
    }

    /** @type {import('api').ApiHandlerNoExtraArgs<'getOrCreateSearchPopup'>} */
    async _onApiGetOrCreateSearchPopup({focus = false, text}) {
        const {tab, created} = await this._getOrCreateSearchPopupWrapper();
        if (focus === true || (focus === 'ifCreated' && created)) {
            await this._focusTab(tab);
        }
        if (typeof text === 'string') {
            const {id} = tab;
            if (typeof id === 'number') {
                await this._updateSearchQuery(id, text, !created);
            }
        }
        const {id} = tab;
        return {tabId: typeof id === 'number' ? id : null, windowId: tab.windowId};
    }

    /** @type {import('api').ApiHandler<'isTabSearchPopup'>} */
    async _onApiIsTabSearchPopup({tabId}) {
        const baseUrl = chrome.runtime.getURL('/search.html');
        const tab = typeof tabId === 'number' ? await this._checkTabUrl(tabId, (url) => url !== null && url.startsWith(baseUrl)) : null;
        return (tab !== null);
    }

    /** @type {import('api').ApiHandler<'triggerDatabaseUpdated'>} */
    async _onApiTriggerDatabaseUpdated({type, cause}) {
        await this._triggerDatabaseUpdated(type, cause);
    }

    /** @type {import('api').ApiHandler<'testMecab'>} */
    async _onApiTestMecab() {
        if (!this._mecab.isEnabled()) {
            throw new Error('MeCab not enabled');
        }

        let permissionsOkay = false;
        try {
            permissionsOkay = await hasPermissions({permissions: ['nativeMessaging']});
        } catch (e) {
            // NOP
        }
        if (!permissionsOkay) {
            throw new Error('Insufficient permissions');
        }

        const disconnect = !this._mecab.isConnected();
        try {
            const version = await this._mecab.getVersion();
            if (version === null) {
                throw new Error('Could not connect to native MeCab component');
            }

            const localVersion = this._mecab.getLocalVersion();
            if (version !== localVersion) {
                throw new Error(`MeCab component version not supported: ${version}`);
            }
        } finally {
            // Disconnect if the connection was previously disconnected
            if (disconnect && this._mecab.isEnabled() && !this._mecab.isActive()) {
                this._mecab.disconnect();
            }
        }

        return true;
    }

    /** @type {import('api').ApiHandler<'testYomitanApi'>} */
    async _onApiTestYomitanApi({url}) {
        if (!this._yomitanApi.isEnabled()) {
            throw new Error('Manabitan Api not enabled');
        }

        let permissionsOkay = false;
        try {
            permissionsOkay = await hasPermissions({permissions: ['nativeMessaging']});
        } catch (e) {
            // NOP
        }
        if (!permissionsOkay) {
            throw new Error('Insufficient permissions');
        }

        const disconnect = !this._yomitanApi.isConnected();
        const version = await this._yomitanApi.getRemoteVersion(url, disconnect);
        if (version === null) {
            throw new Error('Could not connect to native Manabitan API component');
        }

        const localVersion = this._yomitanApi.getLocalVersion();
        if (version !== localVersion) {
            throw new Error(`Manabitan API component version not supported: ${version}`);
        }

        return true;
    }

    /** @type {import('api').ApiHandler<'isTextLookupWorthy'>} */
    _onApiIsTextLookupWorthy({text, language}) {
        return isTextLookupWorthy(text, language);
    }

    /** @type {import('api').ApiHandler<'getTermFrequencies'>} */
    async _onApiGetTermFrequencies({termReadingList, dictionaries}) {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        return await this._translator.getTermFrequencies(termReadingList, dictionaries);
    }

    /** @type {import('api').ApiHandler<'findAnkiNotes'>} */
    async _onApiFindAnkiNotes({query}) {
        return await this._anki.findNotes(query);
    }

    /** @type {import('api').ApiHandler<'openCrossFramePort'>} */
    _onApiOpenCrossFramePort({targetTabId, targetFrameId}, sender) {
        const sourceTabId = (sender && sender.tab ? sender.tab.id : null);
        if (typeof sourceTabId !== 'number') {
            throw new Error('Port does not have an associated tab ID');
        }
        const sourceFrameId = sender.frameId;
        if (typeof sourceFrameId !== 'number') {
            throw new Error('Port does not have an associated frame ID');
        }

        /** @type {import('cross-frame-api').CrossFrameCommunicationPortDetails} */
        const sourceDetails = {
            name: 'cross-frame-communication-port',
            otherTabId: targetTabId,
            otherFrameId: targetFrameId,
        };
        /** @type {import('cross-frame-api').CrossFrameCommunicationPortDetails} */
        const targetDetails = {
            name: 'cross-frame-communication-port',
            otherTabId: sourceTabId,
            otherFrameId: sourceFrameId,
        };
        /** @type {?chrome.runtime.Port} */
        let sourcePort = null;
        /** @type {?chrome.runtime.Port} */
        let targetPort = null;

        const cleanup = () => {
            this._checkLastError(chrome.runtime.lastError);
            const ports = [targetPort, sourcePort];
            targetPort = null;
            sourcePort = null;
            for (const port of ports) {
                if (port === null) { continue; }
                try {
                    port.disconnect();
                } catch (e) {
                    // An invalidated endpoint must not prevent closing its peer.
                }
            }
        };

        try {
            sourcePort = chrome.tabs.connect(sourceTabId, {frameId: sourceFrameId, name: JSON.stringify(sourceDetails)});
            targetPort = chrome.tabs.connect(targetTabId, {frameId: targetFrameId, name: JSON.stringify(targetDetails)});
            sourcePort.onMessage.addListener((message) => {
                try {
                    if (targetPort !== null) { targetPort.postMessage(message); }
                } catch (e) {
                    cleanup();
                }
            });
            targetPort.onMessage.addListener((message) => {
                try {
                    if (sourcePort !== null) { sourcePort.postMessage(message); }
                } catch (e) {
                    cleanup();
                }
            });
            sourcePort.onDisconnect.addListener(cleanup);
            targetPort.onDisconnect.addListener(cleanup);
        } catch (error) {
            cleanup();
            throw error;
        }

        return {targetTabId, targetFrameId};
    }

    /** @type {import('api').ApiHandler<'getLanguageSummaries'>} */
    _onApiGetLanguageSummaries() {
        return getLanguageSummaries();
    }

    /** @type {import('api').ApiHandler<'heartbeat'>} */
    _onApiHeartbeat() {
        this._ensureSharedWorkerBridge();
        return void 0;
    }

    /** @type {import('api').ApiHandler<'forceSync'>} */
    async _onApiForceSync({ankiConnectionIdentity}) {
        try {
            this._anki.assertConnectionIdentity(ankiConnectionIdentity);
            await this._anki.makeAnkiSync();
        } catch (e) {
            log.error(e);
            throw e;
        }
        return void 0;
    }

    /** @type {import('api').ApiHandler<'fetchLocalAudioData'>} */
    async _onApiFetchLocalAudioData({url}) {
        const response = await fetch(url);
        if (!response.ok) {
            log.error(`Local server responded with HTTP status code ${response.status}`);
            return null;
        }

        const contentType = response.headers.get('content-type') || 'audio/mpeg';
        const arrayBuffer = await response.arrayBuffer();

        let binary = '';
        const bytes = new Uint8Array(arrayBuffer);
        for (let i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
        }

        return {
            data: btoa(binary),
            contentType: contentType,
        };
    }

    // Command handlers

    /**
     * @param {undefined|{mode: import('backend').Mode, query?: string}} params
     */
    async _onCommandOpenSearchPage(params) {
        /** @type {import('backend').Mode} */
        let mode = 'existingOrNewTab';
        let query = '';
        if (typeof params === 'object' && params !== null) {
            mode = this._normalizeOpenSettingsPageMode(params.mode, mode);
            const paramsQuery = params.query;
            if (typeof paramsQuery === 'string') { query = paramsQuery; }
        }

        const baseUrl = chrome.runtime.getURL('/search.html');
        /** @type {{[key: string]: string}} */
        const queryParams = {};
        if (query.length > 0) { queryParams.query = query; }
        const queryString = new URLSearchParams(queryParams).toString();
        let queryUrl = baseUrl;
        if (queryString.length > 0) {
            queryUrl += `?${queryString}`;
        }

        /** @type {import('backend').FindTabsPredicate} */
        const predicate = ({url}) => {
            if (url === null || !url.startsWith(baseUrl)) { return false; }
            const parsedUrl = new URL(url);
            const parsedBaseUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;
            const parsedMode = parsedUrl.searchParams.get('mode');
            const modeIsNotSpecial = mode === 'existingOrNewTab' || mode === 'existingOrCurrentTab';
            return parsedBaseUrl === baseUrl && (parsedMode === mode || (!parsedMode && modeIsNotSpecial));
        };

        const openInTab = async () => {
            const tabInfo = /** @type {?import('backend').TabInfo} */ (await this._findTabs(1000, false, predicate, false));
            if (tabInfo !== null) {
                const {tab} = tabInfo;
                const {id} = tab;
                if (typeof id === 'number') {
                    await this._focusTab(tab);
                    if (queryParams.query) {
                        await this._updateSearchQuery(id, queryParams.query, true);
                    }
                    return true;
                }
            }
            return false;
        };

        switch (mode) {
            case 'existingOrNewTab':
                try {
                    if (await openInTab()) { return; }
                } catch (e) {
                    // NOP
                }
                await this._createTab(queryUrl);
                return;
            case 'existingOrCurrentTab':
                try {
                    if (await openInTab()) { return; }
                } catch (e) {
                    // NOP
                }
                await this._updateTab(queryUrl);
                return;
            case 'newTab':
                await this._createTab(queryUrl);
                return;
            case 'popup':
                return;
        }
    }

    /**
     * @param {undefined|{mode: import('backend').Mode, query?: string}} params
     */
    async _onCommandOpenSearchPageCurrentTab(params) {
        /** @type {{mode: import('backend').Mode, query?: string}} */
        const newParams = {mode: 'existingOrCurrentTab'};
        if (typeof params === 'object' && params !== null) {
            newParams.query = params.query;
        }
        await this._onCommandOpenSearchPage(newParams);
    }

    /**
     * @returns {Promise<void>}
     */
    async _onCommandOpenInfoPage() {
        await this._openInfoPage();
    }

    /**
     * @param {undefined|{mode: import('backend').Mode}} params
     */
    async _onCommandOpenSettingsPage(params) {
        /** @type {import('backend').Mode} */
        let mode = 'existingOrNewTab';
        if (typeof params === 'object' && params !== null) {
            mode = this._normalizeOpenSettingsPageMode(params.mode, mode);
        }
        await this._openSettingsPage(mode);
    }

    /** Open the normal Settings page and its existing dictionary installer. */
    async _onCommandOpenReaderJitendexSetup() {
        await this._createTab(chrome.runtime.getURL('/settings.html?readerInstall=jitendex'));
    }

    /**
     * @returns {Promise<void>}
     */
    async _onCommandToggleTextScanning() {
        const {id: profileId} = this._getProfile({current: true}, false);
        if (typeof profileId !== 'string' || profileId.length === 0) { throw new Error('Invalid profile ID'); }
        await this._runOptionsMutation(async () => {
            // Bind the command to its accepted profile, but toggle its latest
            // committed value inside the queue so rapid commands compose.
            const options = clone(this._getOptionsFull(false));
            const matches = options.profiles.filter((profile) => profile.id === profileId);
            if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
            const profile = matches[0];
            profile.options.general.enable = !profile.options.general.enable;
            await this._saveOptions('backend', options);
        });
    }

    /**
     * @returns {Promise<void>}
     */
    async _onCommandOpenPopupWindow() {
        await this._onApiGetOrCreateSearchPopup({focus: true});
    }

    // Utilities

    /**
     * @param {import('settings-modifications').ScopedModification[]} targets
     * @param {string} source
     * @returns {Promise<import('core').Response<import('settings-modifications').ModificationResult>[]>}
     */
    async _modifySettings(targets, source) {
        if (targets.some((target) => (
            target.action === 'removeDictionary' ||
            target.action === 'removeDictionaryByName' ||
            target.action === 'ensureDictionary' ||
            target.action === 'setDictionarySelector' ||
            target.action === 'refreshDictionaryStyles' ||
            (target.action === 'replaceDictionaryName' && typeof target.replacementGuard !== 'undefined')
        ))) {
            // Read installed state after earlier options writes commit. The
            // database proxy serializes this read with import publication.
            // This also prevents stale reconciliation snapshots from restoring
            // settings for a title deleted before this queued operation.
            return await this._modifySettingsQueued(targets, source, async () => {
                const publishedSummaries = this._dictionaryImportPublishedSummaries;
                if (
                    this._dictionaryImportModeActive &&
                    this._dictionaryDatabase instanceof DictionaryDatabaseProxy &&
                    publishedSummaries instanceof Map &&
                    publishedSummaries.size > 0 &&
                    targets.every((target) => (
                        (target.action === 'ensureDictionary' && isObjectNotArray(target.item) && typeof target.item.name === 'string' && publishedSummaries.has(target.item.name)) ||
                        target.action === 'setDictionaryEnabled' ||
                        (target.action === 'setDictionarySelector' && !target.requireDictionaryUninstalled && !target.replacementGuard && typeof target.value === 'string' && publishedSummaries.has(target.value))
                    ))
                ) {
                    return [...publishedSummaries.values()];
                }
                if (!(this._dictionaryImportModeActive && this._dictionaryDatabase instanceof DictionaryDatabaseProxy)) {
                    await this._ensureDictionaryDatabaseReady();
                }
                return await this._dictionaryDatabase.getDictionaryInfo();
            });
        }
        return await this._modifySettingsQueued(targets, source);
    }

    /**
     * @param {import('settings-modifications').ScopedModification[]} targets
     * @param {string} source
     * @param {null|(() => Promise<import('dictionary-importer').Summary[]>)} [getDictionaryInfo]
     * @returns {Promise<import('core').Response<import('settings-modifications').ModificationResult>[]>}
     */
    async _modifySettingsQueued(targets, source, getDictionaryInfo = null) {
        return await this._runOptionsMutation(async () => {
            // This runs inside the options queue and before staging or writing.
            // Do not acquire the dictionary mutation queue here: imports can
            // themselves need to commit settings after publishing.
            // Finish asynchronous comparisons before the live catalog read
            // and before exposing the synchronous staging copy.
            /** @type {Map<import('settings-modifications').ScopedModificationRefreshDictionaryStyles, string>} */
            const priorStyles = new Map();
            for (const target of targets) {
                if (target.action !== 'refreshDictionaryStyles') { continue; }
                const styles = await findPreviousDictionaryStyles(this._getOptionsFull(false).profiles, target.name, target.previousStylesDigest);
                if (styles !== null) { priorStyles.set(target, styles); }
            }
            const dictionaryInfo = getDictionaryInfo !== null ? await getDictionaryInfo() : null;
            const installedDictionaryNames = dictionaryInfo !== null ? new Set(dictionaryInfo.map(({title}) => title)) : null;
            const completedReplacements = dictionaryInfo !== null ? getCompletedDictionaryReplacements(dictionaryInfo) : null;
            // Stage synchronous mutations on an isolated copy. Read APIs
            // continue to observe the last committed options while storage is
            // pending, including when a write eventually fails.
            const previousOptions = this._getOptionsFull(false);
            const stagedOptions = clone(previousOptions);
            /** @type {Map<string, Record<string, unknown>>} */
            const expectedDictionaryRows = new Map();
            for (const target of targets) {
                if (target.action !== 'setDictionaryField' || typeof target.profileId !== 'string' || !Number.isInteger(target.index)) { continue; }
                const originalProfile = previousOptions.profiles.find((profile) => isObjectNotArray(profile) && profile.id === target.profileId);
                const originalDictionaries = originalProfile?.options?.dictionaries;
                const stagedProfile = stagedOptions.profiles.find((profile) => isObjectNotArray(profile) && profile.id === target.profileId);
                const stagedDictionaries = stagedProfile?.options?.dictionaries;
                const originalEntry = Array.isArray(originalDictionaries) ? originalDictionaries[target.index] : null;
                const stagedEntry = Array.isArray(stagedDictionaries) ? stagedDictionaries[target.index] : null;
                const rowKey = `${target.profileId}:${target.index}`;
                if (!expectedDictionaryRows.has(rowKey) && isObjectNotArray(originalEntry) && isObjectNotArray(stagedEntry)) {
                    expectedDictionaryRows.set(rowKey, /** @type {Record<string, unknown>} */ (stagedEntry));
                }
            }
            /** @type {import('core').Response<import('settings-modifications').ModificationResult>[]} */
            const results = [];
            let hasChanges = false;
            this._options = stagedOptions;
            try {
                for (const target of targets) {
                    try {
                        if (target.action === 'refreshDictionaryStyles') {
                            const changed = this._refreshDictionaryStyles(target, dictionaryInfo, priorStyles.get(target));
                            results.push({result: changed});
                            hasChanges ||= changed;
                            continue;
                        }
                        if ((target.action === 'replaceDictionaryName' || target.action === 'setDictionarySelector') && target.replacementGuard) {
                            const guard = target.replacementGuard;
                            const candidates = completedReplacements?.get(guard.sourceName);
                            const replacement = candidates?.length === 1 ? candidates[0] : null;
                            const targetName = target.action === 'replaceDictionaryName' ? target.name : target.value;
                            if (
                                !replacement || replacement.title !== targetName ||
                                (target.action === 'replaceDictionaryName' ? target.sourceName : target.expectedValue) !== guard.sourceName ||
                                replacement.storageGenerationId !== guard.generationId ||
                                replacement.updateSessionToken !== guard.updateSessionToken
                            ) {
                                // A stale page cannot recover preferences into
                                // a deleted/replaced target or away from a source
                                // which has since been installed again.
                                results.push({result: false});
                                continue;
                            }
                        }
                        if (target.action === 'removeDictionary' && installedDictionaryNames?.has(target.name)) {
                            this._getDictionarySettingsRemovalArray(target);
                            results.push({result: []});
                            continue;
                        }
                        /** @type {Record<string, unknown>|null} */
                        const expectedDictionaryEntry = target.action === 'setDictionaryField' ?
                            expectedDictionaryRows.get(`${target.profileId}:${target.index}`) ?? null :
null;
                        const result = this._modifySetting(target, installedDictionaryNames, previousOptions, expectedDictionaryEntry);
                        results.push({result: clone(result)});
                        const noOpAction = (
                            target.action === 'ensureDictionary' ||
                            target.action === 'setDictionaryEnabled' ||
                            target.action === 'setDictionarySelector' ||
                            target.action === 'replaceDictionaryName' ||
                            target.action === 'setDictionaryField'
                        );
                        const removalAction = target.action === 'removeDictionary' || target.action === 'removeDictionaryByName';
                        const dictionaryFieldChanged = target.action === 'setDictionaryField' && result !== null && typeof result === 'object' && /** @type {{changed?: unknown}} */ (result).changed === true;
                        if (noOpAction ? (target.action === 'setDictionaryField' ? dictionaryFieldChanged : result === true) : (!removalAction || (Array.isArray(result) && result.length > 0))) { hasChanges = true; }
                    } catch (e) {
                        results.push({error: ExtensionError.serialize(e)});
                    }
                }
            } finally {
                this._options = previousOptions;
            }
            if (!hasChanges) {
                // No successful mutation: keep the previous state and skip
                // persistence, notifications, and runtime cache resets.
                return results;
            }
            await this._saveOptions(source, stagedOptions);
            return results;
        });
    }

    /**
     * Read the new stylesheet from the installed generation inside the options
     * queue. Only rows still using the prior archive's CSS follow its update.
     * @param {import('settings-modifications').ScopedModificationRefreshDictionaryStyles} target
     * @param {import('dictionary-importer').Summary[]|null} dictionaryInfo
     * @param {string|undefined} previousStyles
     * @returns {boolean}
     * @throws {Error} If the request is malformed or scoped to one profile.
     */
    _refreshDictionaryStyles(target, dictionaryInfo, previousStyles) {
        const {name, generationId, updateSessionToken, previousStylesDigest} = target;
        if (
            target.scope !== 'global' || typeof name !== 'string' || !name ||
            typeof generationId !== 'string' || !generationId ||
            typeof updateSessionToken !== 'string' || !updateSessionToken ||
            typeof previousStylesDigest !== 'string'
        ) { throw new Error('Invalid dictionary stylesheet update'); }
        const installed = dictionaryInfo?.find(({title}) => title === name);
        if (
            typeof previousStyles !== 'string' || !installed || !hasStyleReplacementReceipt(installed) ||
            installed.storageGenerationId !== generationId || installed.updateSessionToken !== updateSessionToken ||
            installed.previousStylesDigest !== previousStylesDigest || installed.styles === previousStyles
        ) { return false; }

        let changed = false;
        for (const profile of this._getOptionsFull(true).profiles) {
            for (const entry of profile.options.dictionaries) {
                if (entry.name !== name || (entry.styles ?? '') !== previousStyles) { continue; }
                entry.styles = installed.styles;
                changed = true;
            }
        }
        return changed;
    }

    /**
     * Serialize settings mutations, not just storage operations. A transport
     * error must not let an older rollback clobber a newer user change.
     * @template T
     * @param {() => Promise<T>} operation
     * @returns {Promise<T>}
     */
    _runOptionsMutation(operation) {
        const previous = this._optionsMutationTail ?? Promise.resolve();
        const current = previous.then(operation);
        this._optionsMutationTail = current.then(() => {}, () => {});
        return current;
    }

    /**
     * @returns {Promise<{tab: chrome.tabs.Tab, created: boolean}>}
     */
    _getOrCreateSearchPopupWrapper() {
        if (this._searchPopupTabCreatePromise === null) {
            const promise = this._getOrCreateSearchPopup();
            this._searchPopupTabCreatePromise = promise;
            const clearPromise = () => {
                if (this._searchPopupTabCreatePromise === promise) {
                    this._searchPopupTabCreatePromise = null;
                }
            };
            void promise.then(clearPromise, clearPromise);
        }
        return this._searchPopupTabCreatePromise;
    }

    /**
     * @returns {Promise<{tab: chrome.tabs.Tab, created: boolean}>}
     */
    async _getOrCreateSearchPopup() {
        // Use existing tab
        const baseUrl = chrome.runtime.getURL('/search.html');
        /**
         * @param {?string} url
         * @returns {boolean}
         */
        const urlPredicate = (url) => url !== null && url.startsWith(baseUrl);
        if (this._searchPopupTabId !== null) {
            const tab = await this._checkTabUrl(this._searchPopupTabId, urlPredicate);
            if (tab !== null) {
                return {tab, created: false};
            }
            this._searchPopupTabId = null;
        }

        // Find existing tab
        const existingTabInfo = await this._findSearchPopupTab(urlPredicate);
        if (existingTabInfo !== null) {
            const existingTab = existingTabInfo.tab;
            const {id} = existingTab;
            if (typeof id === 'number') {
                this._searchPopupTabId = id;
                return {tab: existingTab, created: false};
            }
        }

        // chrome.windows not supported (e.g. on Firefox mobile)
        if (!isObjectNotArray(chrome.windows)) {
            throw new Error('Window creation not supported');
        }

        // Create a new window
        const options = this._getProfileOptions({current: true}, false);
        const createData = this._getSearchPopupWindowCreateData(baseUrl, options);
        const {popupWindow: {windowState}} = options;
        const popupWindow = await this._createWindow(createData);
        if (windowState !== 'normal' && typeof popupWindow.id === 'number') {
            await this._updateWindow(popupWindow.id, {state: windowState});
        }

        const {tabs} = popupWindow;
        if (!Array.isArray(tabs) || tabs.length === 0) {
            throw new Error('Created window did not contain a tab');
        }

        const tab = tabs[0];
        const {id} = tab;
        if (typeof id !== 'number') {
            throw new Error('Tab does not have an id');
        }
        await this._waitUntilTabFrameIsReady(id, 0, 2000);

        await this._sendMessageTabPromise(
            id,
            {action: 'searchDisplayControllerSetMode', params: {mode: 'popup'}},
            {frameId: 0},
        );

        this._searchPopupTabId = id;
        return {tab, created: true};
    }

    /**
     * @param {(url: ?string) => boolean} urlPredicate
     * @returns {Promise<?import('backend').TabInfo>}
     */
    async _findSearchPopupTab(urlPredicate) {
        /** @type {import('backend').FindTabsPredicate} */
        const predicate = async ({url, tab}) => {
            const {id} = tab;
            if (typeof id === 'undefined' || !urlPredicate(url)) { return false; }
            try {
                const mode = await this._sendMessageTabPromise(
                    id,
                    {action: 'searchDisplayControllerGetMode'},
                    {frameId: 0},
                );
                return mode === 'popup';
            } catch (e) {
                return false;
            }
        };
        return /** @type {?import('backend').TabInfo} */ (await this._findTabs(1000, false, predicate, true));
    }

    /**
     * @param {string} urlParam
     * @returns {Promise<boolean>}
     */
    async _tabExists(urlParam) {
        const baseUrl = chrome.runtime.getURL(urlParam);
        /** @type {import('backend').FindTabsPredicate} */
        const predicate = ({url}) => url !== null && url.startsWith(baseUrl);
        return await this._findTabs(1000, false, predicate, false) !== null;
    }

    /**
     * @param {string} url
     * @param {import('settings').ProfileOptions} options
     * @returns {chrome.windows.CreateData}
     */
    _getSearchPopupWindowCreateData(url, options) {
        const {popupWindow: {width, height, left, top, useLeft, useTop, windowType}} = options;
        return {
            url,
            width,
            height,
            left: useLeft ? left : void 0,
            top: useTop ? top : void 0,
            type: windowType,
            state: 'normal',
        };
    }

    /**
     * @param {chrome.windows.CreateData} createData
     * @returns {Promise<chrome.windows.Window>}
     */
    _createWindow(createData) {
        return new Promise((resolve, reject) => {
            chrome.windows.create(
                createData,
                (result) => {
                    const error = chrome.runtime.lastError;
                    if (error) {
                        reject(new Error(error.message));
                    } else {
                        resolve(/** @type {chrome.windows.Window} */ (result));
                    }
                },
            );
        });
    }

    /**
     * @param {number} windowId
     * @param {chrome.windows.UpdateInfo} updateInfo
     * @returns {Promise<chrome.windows.Window>}
     */
    _updateWindow(windowId, updateInfo) {
        return new Promise((resolve, reject) => {
            chrome.windows.update(
                windowId,
                updateInfo,
                (result) => {
                    const error = chrome.runtime.lastError;
                    if (error) {
                        reject(new Error(error.message));
                    } else {
                        resolve(result);
                    }
                },
            );
        });
    }

    /**
     * @param {number} tabId
     * @param {string} text
     * @param {boolean} animate
     * @returns {Promise<void>}
     */
    async _updateSearchQuery(tabId, text, animate) {
        await this._sendMessageTabPromise(
            tabId,
            {action: 'searchDisplayControllerUpdateSearchQuery', params: {text, animate}},
            {frameId: 0},
        );
    }

    /**
     * @param {string} source
     */
    _applyOptions(source) {
        this._translatorProfileOptionsCache = new WeakMap();
        const options = this._getProfileOptions({current: true}, false);
        this._updateBadge();

        const enabled = options.general.enable;

        /** @type {?string} */
        let apiKey = options.anki.apiKey;
        if (apiKey === '') { apiKey = null; }
        this._anki.server = options.anki.server;
        this._anki.enabled = options.anki.enable;
        this._anki.apiKey = apiKey;

        this._mecab.setEnabled(options.parsing.enableMecabParser && enabled);

        void this._yomitanApi.setEnabled(options.general.enableYomitanApi && enabled);

        if (options.clipboard.enableBackgroundMonitor && enabled) {
            this._clipboardMonitor.start();
        } else {
            this._clipboardMonitor.stop();
        }

        this._setupContextMenu(options);

        void this._accessibilityController.update(this._getOptionsFull(false));

        this._clearTextParseCache();
        if (!this._dictionaryImportModeActive) {
            void this._translator.clearDatabaseCaches();
        }

        this._sendMessageAllTabsIgnoreResponse({action: 'applicationOptionsUpdated', params: {source}});
    }

    /**
     * @param {import('settings').ProfileOptions} options
     */
    _setupContextMenu(options) {
        try {
            if (!chrome.contextMenus) { return; }

            if (options.general.enableContextMenuScanSelected) {
                chrome.contextMenus.create({
                    id: 'yomitan_lookup',
                    title: 'Lookup in Manabitan',
                    contexts: ['selection'],
                }, () => this._checkLastError(chrome.runtime.lastError));
            } else {
                chrome.contextMenus.remove('yomitan_lookup', () => this._checkLastError(chrome.runtime.lastError));
            }
        } catch (e) {
            log.error(e);
        }
    }

    /** */
    _attachOmniboxListener() {
        try {
            if (!chrome.omnibox) { return; }
            chrome.omnibox.onInputEntered.addListener((text) => {
                const newURL = 'search.html?query=' + encodeURIComponent(text);
                void chrome.tabs.create({url: newURL});
            });
        } catch (e) {
            log.error(e);
        }
    }

    /**
     * @param {boolean} useSchema
     * @returns {import('settings').Options}
     * @throws {Error}
     */
    _getOptionsFull(useSchema) {
        const options = this._options;
        if (options === null) { throw new Error('Options is null'); }
        return useSchema ? /** @type {import('settings').Options} */ (this._optionsUtil.createValidatingProxy(options)) : options;
    }

    /**
     * @param {import('settings').OptionsContext} optionsContext
     * @param {boolean} useSchema
     * @returns {import('settings').ProfileOptions}
     */
    _getProfileOptions(optionsContext, useSchema) {
        return this._getProfile(optionsContext, useSchema).options;
    }

    /**
     * @param {import('settings').OptionsContext} optionsContext
     * @param {boolean} useSchema
     * @returns {import('settings').Profile}
     * @throws {Error}
     */
    _getProfile(optionsContext, useSchema) {
        const options = this._getOptionsFull(useSchema);
        const profiles = options.profiles;
        if (
            !optionsContext.current &&
            typeof optionsContext.index === 'number' &&
            Object.hasOwn(optionsContext, 'profileId')
        ) {
            const {profileId} = optionsContext;
            if (typeof profileId !== 'string' || profileId.length === 0) { throw new Error('Invalid profile ID'); }
            const matches = profiles.filter((profile) => isObjectNotArray(profile) && profile.id === profileId);
            if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
            return matches[0];
        }
        if (!optionsContext.current) {
            if (typeof optionsContext.index === 'number') {
                // Specific index
                const {index} = optionsContext;
                if (index < 0 || index >= profiles.length) {
                    throw this._createDataError(`Invalid profile index: ${index}`, optionsContext);
                }
                return profiles[index];
            }
            // From context
            const profile = this._getProfileFromContext(options, optionsContext);
            if (profile !== null) {
                return profile;
            }
        }
        // Default
        const {profileCurrent} = options;
        if (profileCurrent < 0 || profileCurrent >= profiles.length) {
            throw this._createDataError(`Invalid current profile index: ${profileCurrent}`, optionsContext);
        }
        return profiles[profileCurrent];
    }

    /**
     * @param {import('settings').Options} options
     * @param {import('settings').OptionsContext} optionsContext
     * @returns {?import('settings').Profile}
     */
    _getProfileFromContext(options, optionsContext) {
        const normalizedOptionsContext = normalizeContext(optionsContext);

        let index = 0;
        for (const profile of options.profiles) {
            const conditionGroups = profile.conditionGroups;

            let schema;
            if (index < this._profileConditionsSchemaCache.length) {
                schema = this._profileConditionsSchemaCache[index];
            } else {
                schema = createSchema(conditionGroups);
                this._profileConditionsSchemaCache.push(schema);
            }

            if (conditionGroups.length > 0 && schema.isValid(normalizedOptionsContext)) {
                return profile;
            }
            ++index;
        }

        return null;
    }

    /**
     * @param {string} message
     * @param {unknown} data
     * @returns {ExtensionError}
     */
    _createDataError(message, data) {
        const error = new ExtensionError(message);
        error.data = data;
        return error;
    }

    /**
     * @returns {void}
     */
    _clearProfileConditionsSchemaCache() {
        this._profileConditionsSchemaCache = [];
    }

    /**
     * @param {unknown} _ignore
     */
    _checkLastError(_ignore) {
        // NOP
    }

    /**
     * @param {string} command
     * @param {import('core').SerializableObject|undefined} params
     * @returns {boolean}
     */
    _runCommand(command, params) {
        const handler = this._commandHandlers.get(command);
        if (typeof handler !== 'function') { return false; }

        void handler(params).catch((error) => { log.error(error); });
        return true;
    }

    /**
     * @param {string} text
     * @param {number} scanLength
     * @param {import('settings').OptionsContext} optionsContext
     * @param {import('api').ApiParam<'parseText', 'useAllFrequencyDictionaries'>} useAllFrequencyDictionaries
     * @returns {Promise<import('api').ParseTextLine[]>}
     */
    async _textParseScanning(text, scanLength, optionsContext, useAllFrequencyDictionaries) {
        await this._ensureDictionaryDatabaseReady();
        const cacheGeneration = this._textParseCacheGeneration;
        /** @type {import('translator').FindTermsMode} */
        const mode = 'simple';
        const options = this._getProfileOptions(optionsContext, false);
        const profileId = typeof optionsContext.index === 'number' ? optionsContext.profileId : void 0;

        /** @type {import('api').FindTermsDetails} */
        const details = {matchType: 'exact', deinflect: true};
        const findTermsOptions = this._getTranslatorFindTermsOptions(mode, details, options);
        if (useAllFrequencyDictionaries) { findTermsOptions.useAllFrequencyDictionaries = true; }
        /** @type {import('api').ParseTextLine[]} */
        const results = [];
        let previousUngroupedSegment = null;
        let i = 0;
        const ii = text.length;
        while (i < ii) {
            const codePoint = /** @type {number} */ (text.codePointAt(i));
            const character = String.fromCodePoint(codePoint);
            // Scan lengths count characters. Translator spans and i use UTF-16 offsets.
            const substring = readCodePointsForward(text, i, scanLength);
            const metadataMode = useAllFrequencyDictionaries === true ? 1 : 0;
            const cacheKey = JSON.stringify([optionsContext.current, optionsContext.index, profileId, metadataMode, substring]);
            let cached = this._textParseCacheGeneration === cacheGeneration ? this._textParseCache.get(cacheKey) : void 0;
            if (typeof cached === 'undefined') {
                const {dictionaryEntries, originalTextLength, dictionaryAvailability} = await this._translator.findTerms(
                    mode,
                    substring,
                    findTermsOptions,
                );
                /** @type {import('api').ParseTextSegment[]} */
                const textSegments = [];
                if (dictionaryEntries.length > 0 &&
                originalTextLength > 0 &&
                (originalTextLength !== character.length || isCodePointJapanese(codePoint))
                ) {
                    const {headwords: [{term, reading}]} = dictionaryEntries[0];
                    const source = substring.substring(0, originalTextLength);
                    for (const {text: text2, reading: reading2} of distributeFuriganaInflected(term, reading, source)) {
                        textSegments.push({text: text2, reading: reading2});
                    }
                    if (textSegments.length > 0) {
                        const token = textSegments.map((s) => s.text).join('');
                        const trimmedHeadwords = [];
                        for (const dictionaryEntry of dictionaryEntries) {
                            const validHeadwords = [];
                            for (const headword of dictionaryEntry.headwords) {
                                const validSources = [];
                                for (const src of headword.sources) {
                                    if (src.originalText !== token) { continue; }
                                    if (!src.isPrimary) { continue; }
                                    if (src.matchType !== 'exact') { continue; }
                                    validSources.push(src);
                                }
                                if (validSources.length > 0) {
                                    validHeadwords.push({
                                        term: headword.term,
                                        reading: headword.reading,
                                        sources: validSources,
                                        frequencies: dictionaryEntry.frequencies.filter((f) => f.headwordIndex === headword.headwordIndex),
                                        pronunciations: dictionaryEntry.pronunciations.filter((p) => p.headwordIndex === headword.headwordIndex),
                                    });
                                }
                            }
                            if (validHeadwords.length > 0) { trimmedHeadwords.push(validHeadwords); }
                        }
                        textSegments[0].headwords = trimmedHeadwords;
                    }
                }
                cached = {originalTextLength, textSegments};
                // Repair can complete without a database update. Retry partial readings and misses.
                if (!dictionaryAvailability?.length && typeof optionsContext.index !== 'undefined' && this._textParseCacheGeneration === cacheGeneration) {
                    this._textParseCache.set(cacheKey, cached);
                }
            }
            const {originalTextLength, textSegments} = cached;
            if (textSegments.length > 0) {
                previousUngroupedSegment = null;
                results.push(textSegments);
                i += originalTextLength;
            } else {
                if (previousUngroupedSegment === null) {
                    previousUngroupedSegment = {text: character, reading: ''};
                    results.push([previousUngroupedSegment]);
                } else {
                    previousUngroupedSegment.text += character;
                }
                i += character.length;
            }
        }
        return results;
    }

    /** Clears parsed readings without allowing older lookups to repopulate them. */
    _clearTextParseCache() {
        this._textParseCache?.clear();
        this._textParseCacheGeneration = (this._textParseCacheGeneration ?? 0) + 1;
    }

    /**
     * @param {string} text
     * @returns {Promise<import('backend').MecabParseResults>}
     */
    async _textParseMecab(text) {
        let parseTextResults;
        try {
            parseTextResults = await this._mecab.parseText(text);
        } catch (e) {
            return [];
        }

        /** @type {import('backend').MecabParseResults} */
        const results = [];
        for (const {name, lines} of parseTextResults) {
            /** @type {import('api').ParseTextLine[]} */
            const result = [];
            for (const line of lines) {
                for (const {term, reading, source} of line) {
                    const termParts = [];
                    for (const {text: text2, reading: reading2} of distributeFuriganaInflected(
                        term.length > 0 ? term : source,
                        jpConvertKatakanaToHiragana(reading),
                        source,
                    )) {
                        termParts.push({text: text2, reading: reading2});
                    }
                    result.push(termParts);
                }
                result.push([{text: '\n', reading: ''}]);
            }
            results.push([name, result]);
        }
        return results;
    }

    /**
     * @param {import('settings-modifications').OptionsScope} target
     * @returns {import('settings').Options|import('settings').ProfileOptions}
     * @throws {Error}
     */
    _getModifySettingObject(target) {
        const scope = target.scope;
        switch (scope) {
            case 'profile':
            {
                if (Object.hasOwn(target, 'profileId')) {
                    const {profileId} = target;
                    if (typeof profileId !== 'string' || profileId.length === 0) { throw new Error('Invalid profile ID'); }
                    const {profiles} = this._getOptionsFull(true);
                    const matches = profiles.filter((profile) => isObjectNotArray(profile) && profile.id === profileId);
                    if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
                    return matches[0].options;
                }
                const {optionsContext} = target;
                if (typeof optionsContext !== 'object' || optionsContext === null) { throw new Error('Invalid optionsContext'); }
                return /** @type {import('settings').ProfileOptions} */ (this._getProfileOptions(optionsContext, true));
            }
            case 'global':
                return /** @type {import('settings').Options} */ (this._getOptionsFull(true));
            default:
                throw new Error(`Invalid scope: ${scope}`);
        }
    }

    /**
     * @param {import('settings-modifications').OptionsScope&import('settings-modifications').Read} target
     * @returns {unknown}
     * @throws {Error}
     */
    _getSetting(target) {
        const options = this._getModifySettingObject(target);
        const accessor = new ObjectPropertyAccessor(options);
        const {path} = target;
        if (typeof path !== 'string') { throw new Error('Invalid path'); }
        return accessor.get(ObjectPropertyAccessor.getPathArray(path));
    }

    /**
     * @param {import('settings-modifications').ScopedModification} target
     * @param {Set<string>|null} [installedDictionaryNames]
     * @param {import('settings').Options|null} [originalOptions]
     * @param {Record<string, unknown>|null} [expectedDraftEntry]
     * @returns {import('settings-modifications').ModificationResult}
     * @throws {Error}
     */
    _modifySetting(target, installedDictionaryNames = null, originalOptions = null, expectedDraftEntry = null) {
        const options = this._getModifySettingObject(target);
        const accessor = new ObjectPropertyAccessor(options);
        const action = target.action;
        switch (action) {
            case 'setDictionaryField':
            {
                const {profileId, index, expectedEntry, field, value} = target;
                const allowedFields = new Set([
                    'alias',
                    'enabled',
                    'allowSecondarySearches',
                    'definitionsCollapsible',
                    'partsOfSpeechFilter',
                    'useDeinflections',
                ]);
                if (
                    target.scope !== 'profile' ||
                    typeof profileId !== 'string' || profileId.length === 0 ||
                    !Number.isInteger(index) || index < 0 ||
                    !isObjectNotArray(expectedEntry) ||
                    typeof field !== 'string' || !allowedFields.has(field)
                ) {
                    throw new Error('Invalid dictionary field update');
                }
                if (originalOptions === null) { throw new Error('Missing dictionary field snapshot'); }
                if (expectedDraftEntry === null) { return {stale: true}; }
                const originalProfiles = originalOptions.profiles.filter((profile) => isObjectNotArray(profile) && profile.id === profileId);
                if (originalProfiles.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
                const originalDictionaries = originalProfiles[0].options?.dictionaries;
                if (!Array.isArray(originalDictionaries)) { return {stale: true}; }
                const originalEntry = originalDictionaries[index];
                if (!isObjectNotArray(originalEntry) || JSON.stringify(originalEntry) !== JSON.stringify(expectedEntry)) { return {stale: true}; }

                const profile = /** @type {import('settings').ProfileOptions} */ (this._getModifySettingObject(target));
                const dictionaries = profile.dictionaries;
                const entry = dictionaries[index];
                if (!isObjectNotArray(entry)) { return {stale: true}; }
                // Validation proxies may wrap the row differently on each read.
                // Check ownership against the raw staged object before writing
                // through the validating proxy.
                const stagedProfiles = this._getOptionsFull(false).profiles.filter((item) => item.id === profileId);
                if (stagedProfiles.length !== 1 || stagedProfiles[0].options.dictionaries[index] !== expectedDraftEntry) { return {stale: true}; }
                const current = /** @type {Record<string, unknown>} */ (entry);
                const changed = current[field] !== value;
                if (changed) { current[field] = clone(value); }
                return {dictionaryEntry: clone(current), value: clone(current[field]), changed};
            }
            case 'ensureDictionary':
            {
                const {profileId, item} = target;
                if (target.scope !== 'global') { throw new Error('Invalid profile settings scope'); }
                if (typeof profileId !== 'string' || profileId.length === 0) { throw new Error('Invalid profile ID'); }
                if (!isObjectNotArray(item) || typeof item.name !== 'string') { throw new Error('Invalid dictionary settings'); }
                if (installedDictionaryNames !== null && !installedDictionaryNames.has(item.name)) { return false; }
                const profilesValue = accessor.get(['profiles']);
                if (!Array.isArray(profilesValue)) { throw new Error('Invalid profiles target'); }
                const profiles = /** @type {{id?: unknown, options?: {dictionaries?: unknown} }[]} */ (profilesValue);
                const matches = profiles.flatMap((profile, index) => (isObjectNotArray(profile) && profile.id === profileId ? [index] : []));
                if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
                const dictionaries = profiles[matches[0]].options?.dictionaries;
                if (!Array.isArray(dictionaries)) { throw new Error('Invalid dictionary settings target'); }
                if (dictionaries.some((entry) => isObjectNotArray(entry) && entry.name === item.name)) { return false; }
                dictionaries.push(clone(item));
                return true;
            }
            case 'setDictionaryEnabled':
            case 'setDictionarySelector':
            case 'removeDictionaryByName':
            case 'replaceDictionaryName':
            {
                const {profileId} = target;
                if (target.scope !== 'global') { throw new Error('Invalid profile settings scope'); }
                if (typeof profileId !== 'string' || profileId.length === 0) { throw new Error('Invalid profile ID'); }
                const profilesValue = accessor.get(['profiles']);
                if (!Array.isArray(profilesValue)) { throw new Error('Invalid profiles target'); }
                const profiles = /** @type {{id?: unknown, options?: {dictionaries?: unknown, general?: Record<string, unknown>, anki?: {cardFormats?: unknown}} }[]} */ (profilesValue);
                const matches = profiles.flatMap((profile, index) => (isObjectNotArray(profile) && profile.id === profileId ? [index] : []));
                if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
                const profile = profiles[matches[0]];
                if (!isObjectNotArray(profile.options)) { throw new Error('Invalid profile settings target'); }
                if (action === 'setDictionaryEnabled') {
                    const {name, alias, value} = target;
                    if (typeof name !== 'string' || typeof alias !== 'string' || typeof value !== 'boolean') { throw new Error('Invalid dictionary settings'); }
                    const dictionaries = profile.options.dictionaries;
                    if (!Array.isArray(dictionaries)) { throw new Error('Invalid dictionary settings target'); }
                    let entry = null;
                    for (const item of dictionaries) {
                        if (isObjectNotArray(item) && item.name === name && item.alias === alias) {
                            entry = item;
                            break;
                        }
                    }
                    if (entry === null) { return false; }
                    if (entry.enabled === value) { return false; }
                    entry.enabled = value;
                    return true;
                }
                if (action === 'setDictionarySelector') {
                    const {selector, expectedValue, value} = target;
                    if (selector !== 'mainDictionary' && selector !== 'sortFrequencyDictionary' && selector !== 'popupBlurByFrequencyDictionary') { throw new Error('Invalid dictionary selector'); }
                    if (typeof target.requireDictionaryUninstalled === 'string' && installedDictionaryNames?.has(target.requireDictionaryUninstalled)) { return false; }
                    if (!isObjectNotArray(profile.options.general)) { throw new Error('Invalid profile general settings'); }
                    if (profile.options.general[selector] !== expectedValue) { return false; }
                    if (profile.options.general[selector] === value) { return false; }
                    profile.options.general[selector] = value;
                    return true;
                }
                if (action === 'replaceDictionaryName') {
                    const {sourceName, name, styles} = target;
                    if (typeof sourceName !== 'string' || typeof name !== 'string' || typeof styles !== 'string') { throw new Error('Invalid dictionary replacement'); }
                    if (sourceName === name) { return false; }
                    const dictionariesValue = profile.options.dictionaries;
                    if (!Array.isArray(dictionariesValue)) { throw new Error('Invalid dictionary settings target'); }
                    const dictionaries = /** @type {unknown[]} */ (dictionariesValue);
                    const replaceFieldMarkers = () => {
                        let changed = false;
                        const ankiOptions = /** @type {{cardFormats?: unknown}|undefined} */ (/** @type {unknown} */ (profile.options?.anki));
                        const cardFormats = ankiOptions?.cardFormats;
                        if (Array.isArray(cardFormats)) {
                            for (const cardFormat of cardFormats) {
                                if (!isObjectNotArray(cardFormat) || !isObjectNotArray(cardFormat.fields)) { continue; }
                                for (const field of Object.values(cardFormat.fields)) {
                                    if (!isObjectNotArray(field) || typeof field.value !== 'string') { continue; }
                                    const result = replaceDictionaryNameFieldMarkers(field.value, sourceName, name);
                                    if (result.changed) {
                                        field.value = result.value;
                                        changed = true;
                                    }
                                }
                            }
                        }
                        return changed;
                    };
                    let changed = false;
                    const liveSourceIndices = dictionaries.flatMap((entry, index) => (
                        isObjectNotArray(entry) && entry.name === sourceName ? [index] : []
                    ));
                    if (liveSourceIndices.length > 0) {
                        // Only target rows present before this operation may
                        // absorb source occurrences. Converted rows must not
                        // collapse later source rows with the same alias.
                        /** @type {Map<unknown, number>} */
                        const initialTargetOccurrences = new Map();
                        for (const candidate of dictionaries) {
                            if (!isObjectNotArray(candidate) || candidate.name !== name) { continue; }
                            const alias = candidate.alias;
                            initialTargetOccurrences.set(alias, (initialTargetOccurrences.get(alias) ?? 0) + 1);
                        }
                        for (let i = liveSourceIndices.length - 1; i >= 0; --i) {
                            const index = liveSourceIndices[i];
                            const entryValue = dictionaries[index];
                            if (!isObjectNotArray(entryValue)) { continue; }
                            const entry = /** @type {Record<string, unknown>} */ (entryValue);
                            const originalAlias = /** @type {unknown} */ (entry.alias);
                            const alias = /** @type {unknown} */ (originalAlias === sourceName ? name : originalAlias);
                            const targetCount = initialTargetOccurrences.get(alias) ?? 0;
                            if (targetCount > 0) {
                                // Keep a newer target alias row and its settings
                                // rather than producing a duplicate from source.
                                initialTargetOccurrences.set(alias, targetCount - 1);
                                dictionaries.splice(index, 1);
                                continue;
                            }
                            entry.name = name;
                            entry.alias = alias;
                            entry.styles = styles;
                        }
                        replaceFieldMarkers();
                        return true;
                    }

                    const fallbackSettings = target.fallbackSettings;
                    if (!Array.isArray(fallbackSettings)) { return replaceFieldMarkers(); }
                    const orderedFallbacks = [...fallbackSettings].sort((a, b) => a.index - b.index);
                    /** @type {Map<unknown, number>} */
                    const initialTargetOccurrences = new Map();
                    for (const candidate of dictionaries) {
                        if (!isObjectNotArray(candidate) || candidate.name !== name) { continue; }
                        const alias = candidate.alias;
                        initialTargetOccurrences.set(alias, (initialTargetOccurrences.get(alias) ?? 0) + 1);
                    }
                    for (const {index: _index, item} of orderedFallbacks) {
                        if (!isObjectNotArray(item) || item.name !== sourceName) { continue; }
                        const alias = /** @type {unknown} */ (item.alias === sourceName ? name : item.alias);
                        // Finalization can be retried after a prior replacement,
                        // or another producer can already have created the target
                        // alias. Preserve that live row and its newer settings.
                        const targetCount = initialTargetOccurrences.get(alias) ?? 0;
                        if (targetCount > 0) {
                            initialTargetOccurrences.set(alias, targetCount - 1);
                            continue;
                        }
                        const replacement = clone(item);
                        replacement.name = name;
                        replacement.alias = alias;
                        replacement.styles = styles;
                        dictionaries.splice(Math.min(_index, dictionaries.length), 0, replacement);
                        changed = true;
                    }
                    return replaceFieldMarkers() || changed;
                }
                const {name} = target;
                if (typeof name !== 'string') { throw new Error('Invalid dictionary name'); }
                const dictionaries = /** @type {unknown[]} */ (profile.options.dictionaries);
                if (!Array.isArray(dictionaries)) { throw new Error('Invalid dictionary settings target'); }
                if (installedDictionaryNames !== null && installedDictionaryNames.has(name)) { return []; }
                /** @type {unknown[]} */
                const removed = [];
                for (let i = dictionaries.length - 1; i >= 0; --i) {
                    const entry = dictionaries[i];
                    if (!isObjectNotArray(entry) || entry.name !== name) { continue; }
                    removed.unshift(...dictionaries.splice(i, 1));
                }
                return removed;
            }
            case 'set':
            {
                const {path, value, expectedValue} = target;
                if (typeof path !== 'string') { throw new Error('Invalid path'); }
                const pathArray = ObjectPropertyAccessor.getPathArray(path);
                if (Object.hasOwn(target, 'expectedValue') && JSON.stringify(accessor.get(pathArray)) !== JSON.stringify(expectedValue)) {
                    const error = new ExtensionError('Setting value changed before update');
                    error.data = {code: 'stale'};
                    throw error;
                }
                accessor.set(pathArray, value);
                return accessor.get(pathArray);
            }
            case 'delete':
            {
                const {path} = target;
                if (typeof path !== 'string') { throw new Error('Invalid path'); }
                accessor.delete(ObjectPropertyAccessor.getPathArray(path));
                return true;
            }
            case 'swap':
            {
                const {path1, path2} = target;
                if (typeof path1 !== 'string') { throw new Error('Invalid path1'); }
                if (typeof path2 !== 'string') { throw new Error('Invalid path2'); }
                accessor.swap(ObjectPropertyAccessor.getPathArray(path1), ObjectPropertyAccessor.getPathArray(path2));
                return true;
            }
            case 'moveDictionary':
            {
                const {path, currentIndex, targetIndex, expectedNames, expectedEntries} = target;
                if (typeof path !== 'string') { throw new Error('Invalid path'); }
                if (!/^dictionaries$/.test(path)) { throw new Error('Invalid dictionary settings path'); }
                if (!Number.isInteger(currentIndex) || !Number.isInteger(targetIndex)) { throw new Error('Invalid dictionary settings index'); }
                if (!Array.isArray(expectedNames) || !expectedNames.every((name) => typeof name === 'string')) { throw new Error('Invalid expected dictionary names'); }
                if (!Array.isArray(expectedEntries) || !expectedEntries.every(isObjectNotArray)) { throw new Error('Invalid expected dictionary entries'); }
                const dictionariesValue = accessor.get(ObjectPropertyAccessor.getPathArray(path));
                if (!Array.isArray(dictionariesValue)) { throw new Error('Invalid target type'); }
                const dictionaries = /** @type {unknown[]} */ (dictionariesValue);
                const currentNames = dictionaries.map((entry) => (
                    isObjectNotArray(entry) ? entry.name : void 0
                ));
                if (
                    currentNames.length !== expectedNames.length ||
                    currentNames.some((name, index) => name !== expectedNames[index])
                ) {
                    throw new Error('Dictionary order changed; reload settings and try again');
                }
                if (expectedEntries.length !== currentNames.length) { throw new Error('Invalid expected dictionary entries'); }
                const duplicateNames = new Set(expectedNames.filter((name, index) => expectedNames.indexOf(name) !== index));
                for (let i = 0; i < expectedNames.length; ++i) {
                    if (duplicateNames.has(expectedNames[i])) {
                        const currentEntry = dictionaries[i];
                        if (!isObjectNotArray(currentEntry) || JSON.stringify(currentEntry) !== JSON.stringify(expectedEntries[i])) {
                            throw new Error('Duplicate dictionary identity changed; reload settings and try again');
                        }
                    }
                }
                if (currentIndex < 0 || currentIndex >= dictionaries.length || targetIndex < 0 || targetIndex >= dictionaries.length) { throw new Error('Invalid dictionary settings index'); }
                if (currentIndex !== targetIndex) {
                    const dictionary = dictionaries[currentIndex];
                    dictionaries.splice(currentIndex, 1);
                    dictionaries.splice(targetIndex, 0, dictionary);
                }
                return true;
            }
            case 'setDefaultProfile':
            {
                const {profileId} = target;
                if (target.scope !== 'global') { throw new Error('Invalid profile settings scope'); }
                if (typeof profileId !== 'string' || profileId.length === 0) { throw new Error('Invalid profile ID'); }
                const profilesValue = accessor.get(['profiles']);
                if (!Array.isArray(profilesValue)) { throw new Error('Invalid profiles target'); }
                const profiles = /** @type {{id?: unknown}[]} */ (profilesValue);
                const matches = profiles.flatMap((profile, index) => (isObjectNotArray(profile) && profile.id === profileId ? [index] : []));
                if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
                accessor.set(['profileCurrent'], matches[0]);
                return matches[0];
            }
            case 'setProfileConditionGroups':
            {
                const {profileId, expectedConditionGroups, value} = target;
                if (target.scope !== 'global') { throw new Error('Invalid profile settings scope'); }
                if (typeof profileId !== 'string' || profileId.length === 0) { throw new Error('Invalid profile ID'); }
                if (!Array.isArray(expectedConditionGroups) || !Array.isArray(value)) { throw new Error('Invalid profile condition groups'); }
                const profilesValue = accessor.get(['profiles']);
                if (!Array.isArray(profilesValue)) { throw new Error('Invalid profiles target'); }
                const profiles = /** @type {Record<string, unknown>[]} */ (profilesValue);
                const matches = profiles.flatMap((profile, index) => (isObjectNotArray(profile) && profile.id === profileId ? [index] : []));
                if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
                const index = matches[0];
                const conditionGroups = profiles[index].conditionGroups;
                if (!Array.isArray(conditionGroups)) { throw new Error('Invalid profile condition groups target'); }
                if (JSON.stringify(conditionGroups) !== JSON.stringify(expectedConditionGroups)) {
                    throw new Error('Profile conditions changed; reload settings and try again');
                }
                accessor.set(['profiles', index, 'conditionGroups'], value);
                return value;
            }
            case 'swapProfiles':
            {
                const {profileId1, profileId2} = target;
                if (target.scope !== 'global') { throw new Error('Invalid profile settings scope'); }
                if (typeof profileId1 !== 'string' || profileId1.length === 0 || typeof profileId2 !== 'string' || profileId2.length === 0 || profileId1 === profileId2) {
                    throw new Error('Invalid profile IDs');
                }
                const profilesValue = accessor.get(['profiles']);
                if (!Array.isArray(profilesValue)) { throw new Error('Invalid profiles target'); }
                const profiles = /** @type {{id?: unknown}[]} */ (profilesValue);
                const findUniqueProfileIndex = (/** @type {string} */ profileId) => {
                    const matches = profiles.flatMap((profile, index) => (isObjectNotArray(profile) && profile.id === profileId ? [index] : []));
                    if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
                    return matches[0];
                };
                const index1 = findUniqueProfileIndex(profileId1);
                const index2 = findUniqueProfileIndex(profileId2);
                const profileCurrent = accessor.get(['profileCurrent']);
                if (typeof profileCurrent !== 'number' || !Number.isInteger(profileCurrent) || profileCurrent < 0 || profileCurrent >= profiles.length) { throw new Error('Invalid current profile index'); }
                accessor.swap(['profiles', index1], ['profiles', index2]);
                if (profileCurrent === index1 || profileCurrent === index2) {
                    accessor.set(['profileCurrent'], profileCurrent === index1 ? index2 : index1);
                }
                return true;
            }
            case 'setProfileName':
            case 'copyProfileOptions':
            case 'resetProfile':
            case 'deleteProfile':
            case 'duplicateProfile':
            {
                if (target.scope !== 'global') { throw new Error('Invalid profile settings scope'); }
                const profilesValue = accessor.get(['profiles']);
                if (!Array.isArray(profilesValue)) { throw new Error('Invalid profiles target'); }
                const profiles = /** @type {Record<string, unknown>[]} */ (profilesValue);
                const findUniqueProfileIndex = (/** @type {unknown} */ profileId) => {
                    if (typeof profileId !== 'string' || profileId.length === 0) { throw new Error('Invalid profile ID'); }
                    const matches = profiles.flatMap((profile, index) => (isObjectNotArray(profile) && profile.id === profileId ? [index] : []));
                    if (matches.length !== 1) { throw new Error('Profile identity changed; reload settings and try again'); }
                    return matches[0];
                };
                switch (target.action) {
                    case 'setProfileName':
                    {
                        if (typeof target.value !== 'string') { throw new Error('Invalid profile name'); }
                        const index = findUniqueProfileIndex(target.profileId);
                        accessor.set(['profiles', index, 'name'], target.value);
                        return target.value;
                    }
                    case 'copyProfileOptions':
                    {
                        findUniqueProfileIndex(target.sourceProfileId);
                        const destinationIndex = findUniqueProfileIndex(target.destinationProfileId);
                        accessor.set(['profiles', destinationIndex, 'options'], target.value);
                        return true;
                    }
                    case 'resetProfile':
                    {
                        const index = findUniqueProfileIndex(target.profileId);
                        if (!isObjectNotArray(target.value)) { throw new Error('Invalid profile reset value'); }
                        const profile = clone(target.value);
                        profile.id = profiles[index].id;
                        profile.name = profiles[index].name;
                        accessor.set(['profiles', index], profile);
                        return profile;
                    }
                    case 'deleteProfile':
                    {
                        if (profiles.length <= 1) { throw new Error('Cannot delete the last profile'); }
                        const index = findUniqueProfileIndex(target.profileId);
                        const profileCurrent = accessor.get(['profileCurrent']);
                        if (typeof profileCurrent !== 'number' || !Number.isInteger(profileCurrent) || profileCurrent < 0 || profileCurrent >= profiles.length) { throw new Error('Invalid current profile index'); }
                        profiles.splice(index, 1);
                        if (profileCurrent >= index) {
                            accessor.set(['profileCurrent'], Math.max(0, Math.min(profileCurrent - 1, profiles.length - 1)));
                        }
                        return true;
                    }
                    case 'duplicateProfile':
                    {
                        const sourceIndex = findUniqueProfileIndex(target.sourceProfileId);
                        const duplicateProfile = target.profile;
                        if (!isObjectNotArray(duplicateProfile) || typeof duplicateProfile.id !== 'string' || duplicateProfile.id.length === 0) { throw new Error('Invalid duplicate profile'); }
                        if (profiles.some((profile) => isObjectNotArray(profile) && profile.id === duplicateProfile.id)) { throw new Error('Duplicate profile ID'); }
                        profiles.splice(profiles.length, 0, {...profiles[sourceIndex], ...duplicateProfile});
                        return profiles.length - 1;
                    }
                    default: throw new Error('Invalid profile action');
                }
            }
            case 'splice':
            {
                const {path, start, deleteCount, items} = target;
                if (typeof path !== 'string') { throw new Error('Invalid path'); }
                if (typeof start !== 'number' || Math.floor(start) !== start) { throw new Error('Invalid start'); }
                if (typeof deleteCount !== 'number' || Math.floor(deleteCount) !== deleteCount) { throw new Error('Invalid deleteCount'); }
                if (!Array.isArray(items)) { throw new Error('Invalid items'); }
                const array = accessor.get(ObjectPropertyAccessor.getPathArray(path));
                if (!Array.isArray(array)) { throw new Error('Invalid target type'); }
                const nextArray = clone(array);
                const removed = nextArray.splice(start, deleteCount, ...items);
                accessor.set(ObjectPropertyAccessor.getPathArray(path), nextArray);
                return removed;
            }
            case 'removeDictionary':
            {
                const {array, name} = this._getDictionarySettingsRemovalArray(target);
                /** @type {unknown[]} */
                const removed = [];
                for (let i = array.length - 1; i >= 0; --i) {
                    const entry = /** @type {unknown} */ (array[i]);
                    if (isObjectNotArray(entry) && entry.name === name) {
                        array.splice(i, 1);
                        removed.unshift(entry);
                    }
                }
                return removed;
            }
            case 'push':
            {
                const {path, items} = target;
                if (typeof path !== 'string') { throw new Error('Invalid path'); }
                if (!Array.isArray(items)) { throw new Error('Invalid items'); }
                const array = accessor.get(ObjectPropertyAccessor.getPathArray(path));
                if (!Array.isArray(array)) { throw new Error('Invalid target type'); }
                const start = array.length;
                array.push(...items);
                return start;
            }
            default:
                throw new Error(`Unknown action: ${action}`);
        }
    }

    /**
     * Validates a dictionary removal and returns its target array without
     * changing it. Also used when an installed title makes the removal a no-op.
     * @param {import('settings-modifications').ScopedModificationRemoveDictionary} target
     * @returns {{array: unknown[], name: string}}
     * @throws {Error}
     */
    _getDictionarySettingsRemovalArray(target) {
        const options = this._getModifySettingObject(target);
        const accessor = new ObjectPropertyAccessor(options);
        const {path, name} = target;
        if (typeof path !== 'string' || !/^profiles\[\d+\]\.options\.dictionaries$/.test(path)) { throw new Error('Invalid dictionary settings path'); }
        if (typeof name !== 'string') { throw new Error('Invalid dictionary name'); }
        const array = accessor.get(ObjectPropertyAccessor.getPathArray(path));
        if (!Array.isArray(array)) { throw new Error('Invalid target type'); }
        return {array, name};
    }

    /**
     * Returns the action's default title.
     * @throws {Error}
     * @returns {string}
     */
    _getBrowserIconTitle() {
        const manifest = /** @type {chrome.runtime.ManifestV3} */ (chrome.runtime.getManifest());
        const action = manifest.action;
        if (typeof action === 'undefined') { throw new Error('Failed to find action'); }
        const defaultTitle = action.default_title;
        if (typeof defaultTitle === 'undefined') { throw new Error('Failed to find default_title'); }

        return defaultTitle;
    }

    /**
     * @returns {void}
     */
    _updateBadge() {
        let title = this._defaultBrowserActionTitle;
        if (title === null || !isObjectNotArray(chrome.action)) {
            // Not ready or invalid
            return;
        }

        let text = '';
        let color = null;
        let status = null;

        if (this._logErrorLevel !== null) {
            switch (this._logErrorLevel) {
                case 'error':
                    text = '!!';
                    color = '#f04e4e';
                    status = 'Error';
                    break;
                default: // 'warn'
                    text = '!';
                    color = '#f0ad4e';
                    status = 'Warning';
                    break;
            }
        } else if (!this._isPrepared) {
            if (this._prepareError) {
                text = '!!';
                color = '#f04e4e';
                status = 'Error';
            } else if (this._badgePrepareDelayTimer === null) {
                text = '...';
                color = '#f0ad4e';
                status = 'Loading';
            }
        } else {
            const options = this._getProfileOptions({current: true}, false);
            if (!options.general.enable) {
                text = 'off';
                color = '#555555';
                status = 'Disabled';
            } else if (!this._hasRequiredPermissionsForSettings(options)) {
                text = '!';
                color = '#f0ad4e';
                status = 'Some settings require additional permissions';
            } else if (!this._isAnyDictionaryEnabled(options)) {
                text = '!';
                color = '#f0ad4e';
                status = 'No dictionaries installed';
            }
        }

        if (color !== null && typeof chrome.action.setBadgeBackgroundColor === 'function') {
            void chrome.action.setBadgeBackgroundColor({color});
        }
        if (text !== null && typeof chrome.action.setBadgeText === 'function') {
            void chrome.action.setBadgeText({text});
        }
        if (typeof chrome.action.setTitle === 'function') {
            if (status !== null) {
                title = `${title} - ${status}`;
            }
            void chrome.action.setTitle({title});
        }
    }

    /**
     * @param {import('settings').ProfileOptions} options
     * @returns {boolean}
     */
    _isAnyDictionaryEnabled(options) {
        for (const {enabled} of options.dictionaries) {
            if (enabled) {
                return true;
            }
        }
        return false;
    }

    /**
     * @param {number} tabId
     * @returns {Promise<?string>}
     */
    async _getTabUrl(tabId) {
        try {
            const response = await this._sendMessageTabPromise(
                tabId,
                {action: 'applicationGetUrl'},
                {frameId: 0},
            );
            const url = typeof response === 'object' && response !== null ? /** @type {import('core').SerializableObject} */ (response).url : void 0;
            if (typeof url === 'string') {
                return url;
            }
        } catch (e) {
            // NOP
        }
        return null;
    }

    /**
     * @returns {Promise<chrome.tabs.Tab[]>}
     */
    _getAllTabs() {
        return new Promise((resolve, reject) => {
            chrome.tabs.query({}, (tabs) => {
                const e = chrome.runtime.lastError;
                if (e) {
                    reject(new Error(e.message));
                } else {
                    resolve(tabs);
                }
            });
        });
    }

    /**
     * This function works around the need to have the "tabs" permission to access tab.url.
     * @param {number} timeout
     * @param {boolean} multiple
     * @param {import('backend').FindTabsPredicate} predicate
     * @param {boolean} predicateIsAsync
     * @returns {Promise<import('backend').TabInfo[]|(?import('backend').TabInfo)>}
     */
    async _findTabs(timeout, multiple, predicate, predicateIsAsync) {
        const tabs = await this._getAllTabs();

        let done = false;
        /**
         * @param {chrome.tabs.Tab} tab
         * @param {(tabInfo: import('backend').TabInfo) => boolean} add
         */
        const checkTab = async (tab, add) => {
            const {id} = tab;
            const url = typeof id === 'number' ? await this._getTabUrl(id) : null;

            if (done) { return; }

            let okay = false;
            const item = {tab, url};
            try {
                const okayOrPromise = predicate(item);
                okay = predicateIsAsync ? await okayOrPromise : /** @type {boolean} */ (okayOrPromise);
            } catch (e) {
                // NOP
            }

            if (okay && !done && add(item)) {
                done = true;
            }
        };

        if (multiple) {
            /** @type {import('backend').TabInfo[]} */
            const results = [];
            /**
             * @param {import('backend').TabInfo} value
             * @returns {boolean}
             */
            const add = (value) => {
                results.push(value);
                return false;
            };
            const checkTabPromises = tabs.map((tab) => checkTab(tab, add));
            await Promise.race([
                Promise.all(checkTabPromises),
                promiseTimeout(timeout),
            ]);
            return results;
        } else {
            const {promise, resolve} = /** @type {import('core').DeferredPromiseDetails<void>} */ (deferPromise());
            /** @type {?import('backend').TabInfo} */
            let result = null;
            /**
             * @param {import('backend').TabInfo} value
             * @returns {boolean}
             */
            const add = (value) => {
                result = value;
                resolve();
                return true;
            };
            const checkTabPromises = tabs.map((tab) => checkTab(tab, add));
            await Promise.race([
                promise,
                Promise.all(checkTabPromises),
                promiseTimeout(timeout),
            ]);
            resolve();
            return result;
        }
    }

    /**
     * @param {chrome.tabs.Tab} tab
     */
    async _focusTab(tab) {
        await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
            const {id} = tab;
            if (typeof id !== 'number') {
                reject(new Error('Cannot focus a tab without an id'));
                return;
            }
            chrome.tabs.update(id, {active: true}, () => {
                const e = chrome.runtime.lastError;
                if (e) {
                    reject(new Error(e.message));
                } else {
                    resolve();
                }
            });
        }));

        if (!(typeof chrome.windows === 'object' && chrome.windows !== null)) {
            // Windows not supported (e.g. on Firefox mobile)
            return;
        }

        try {
            const tabWindow = await this._getWindow(tab.windowId);
            if (!tabWindow.focused) {
                await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
                    chrome.windows.update(tab.windowId, {focused: true}, () => {
                        const e = chrome.runtime.lastError;
                        if (e) {
                            reject(new Error(e.message));
                        } else {
                            resolve();
                        }
                    });
                }));
            }
        } catch (e) {
            // Edge throws exception for no reason here.
        }
    }

    /**
     * @param {number} windowId
     * @returns {Promise<chrome.windows.Window>}
     */
    _getWindow(windowId) {
        return new Promise((resolve, reject) => {
            chrome.windows.get(windowId, {}, (value) => {
                const e = chrome.runtime.lastError;
                if (e) {
                    reject(new Error(e.message));
                } else {
                    resolve(value);
                }
            });
        });
    }

    /**
     * @param {number} tabId
     * @param {number} frameId
     * @param {?number} [timeout=null]
     * @returns {Promise<void>}
     */
    _waitUntilTabFrameIsReady(tabId, frameId, timeout = null) {
        return new Promise((resolve, reject) => {
            /** @type {?import('core').Timeout} */
            let timer = null;

            const readyHandler = () => {
                cleanup();
                resolve();
            };
            const cleanup = () => {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
                this._removeApplicationReadyHandler(tabId, frameId, readyHandler);
            };

            this._addApplicationReadyHandler(tabId, frameId, readyHandler);

            this._sendMessageTabPromise(tabId, {action: 'applicationIsReady'}, {frameId})
                .then(
                    (value) => {
                        if (!value) { return; }
                        cleanup();
                        resolve();
                    },
                    () => {}, // NOP
                );

            if (timeout !== null) {
                timer = setTimeout(() => {
                    timer = null;
                    cleanup();
                    reject(new Error('Timeout'));
                }, timeout);
            }
        });
    }

    /**
     * @template {import('application').ApiNames} TName
     * @param {import('application').ApiMessage<TName>} message
     */
    _sendMessageIgnoreResponse(message) {
        this._webExtension.sendMessageIgnoreResponse(message);
    }

    /**
     * @param {number} tabId
     * @param {import('application').ApiMessageAny} message
     * @param {chrome.tabs.MessageSendOptions} options
     */
    _sendMessageTabIgnoreResponse(tabId, message, options) {
        const callback = () => this._checkLastError(chrome.runtime.lastError);
        chrome.tabs.sendMessage(tabId, message, options, callback);
    }

    /**
     * @param {import('application').ApiMessageAny} message
     */
    _sendMessageAllTabsIgnoreResponse(message) {
        const callback = () => this._checkLastError(chrome.runtime.lastError);
        chrome.tabs.query({}, (tabs) => {
            for (const tab of tabs) {
                const {id} = tab;
                if (typeof id !== 'number') { continue; }
                chrome.tabs.sendMessage(id, message, callback);
            }
        });
    }

    /**
     * @template {import('application').ApiNames} TName
     * @param {number} tabId
     * @param {import('application').ApiMessage<TName>} message
     * @param {chrome.tabs.MessageSendOptions} options
     * @returns {Promise<import('application').ApiReturn<TName>>}
     */
    _sendMessageTabPromise(tabId, message, options) {
        return new Promise((resolve, reject) => {
            /**
             * @param {unknown} response
             */
            const callback = (response) => {
                try {
                    resolve(/** @type {import('application').ApiReturn<TName>} */ (this._getMessageResponseResult(response)));
                } catch (error) {
                    reject(error);
                }
            };

            chrome.tabs.sendMessage(tabId, message, options, callback);
        });
    }

    /**
     * @param {unknown} response
     * @returns {unknown}
     * @throws {Error}
     */
    _getMessageResponseResult(response) {
        const error = chrome.runtime.lastError;
        if (error) {
            throw new Error(error.message);
        }
        if (typeof response !== 'object' || response === null) {
            throw new Error('Tab did not respond');
        }
        const responseError = /** @type {import('core').Response<unknown>} */ (response).error;
        if (typeof responseError === 'object' && responseError !== null) {
            throw ExtensionError.deserialize(responseError);
        }
        return /** @type {import('core').Response<unknown>} */ (response).result;
    }

    /**
     * @param {number} tabId
     * @param {(url: ?string) => boolean} urlPredicate
     * @returns {Promise<?chrome.tabs.Tab>}
     */
    async _checkTabUrl(tabId, urlPredicate) {
        let tab;
        try {
            tab = await this._getTabById(tabId);
        } catch (e) {
            return null;
        }

        const url = await this._getTabUrl(tabId);
        const isValidTab = urlPredicate(url);
        return isValidTab ? tab : null;
    }

    /**
     * @param {number} tabId
     * @param {number} frameId
     * @param {'jpeg'|'png'} format
     * @param {number} quality
     * @returns {Promise<string>}
     */
    async _getScreenshot(tabId, frameId, format, quality) {
        const tab = await this._getTabById(tabId);
        const {windowId} = tab;
        if (!tab.active) { throw new Error('The screenshot source tab is no longer active'); }

        let token = null;
        let invalidated = false;
        const eventListeners = new EventListenerCollection();
        /**
         * @returns {Promise<void>}
         */
        const assertCurrentTab = async () => {
            const currentTab = await this._getTabById(tabId);
            if (invalidated || !currentTab.active || currentTab.windowId !== windowId || currentTab.url !== tab.url) {
                throw new Error('The screenshot source tab changed during capture');
            }
        };
        try {
            // captureVisibleTab selects by window, not tab. Keep observing the
            // owner across popup hiding and capture, including away-and-back
            // switches that a final tabs.get alone cannot detect.
            eventListeners.addListener(chrome.tabs.onActivated, (activeInfo) => {
                if (activeInfo.windowId === windowId && activeInfo.tabId !== tabId) { invalidated = true; }
            });
            eventListeners.addListener(chrome.tabs.onUpdated, (updatedTabId, changeInfo) => {
                if (updatedTabId === tabId && (changeInfo.status === 'loading' || (typeof changeInfo.url === 'string' && changeInfo.url !== tab.url))) {
                    invalidated = true;
                }
            });
            /**
             * @param {number} removedTabId
             */
            const onOwnerRemoved = (removedTabId) => {
                if (removedTabId === tabId) { invalidated = true; }
            };
            eventListeners.addListener(chrome.tabs.onRemoved, onOwnerRemoved);
            eventListeners.addListener(chrome.tabs.onDetached, onOwnerRemoved);
            if (typeof tabId === 'number' && typeof frameId === 'number') {
                const action = 'frontendSetAllVisibleOverride';
                const params = {value: false, priority: 0, awaitFrame: true};
                token = await this._sendMessageTabPromise(tabId, {action, params}, {frameId});
            }

            await assertCurrentTab();
            /** @type {Promise<string>} */
            const capture = new Promise((resolve, reject) => {
                chrome.tabs.captureVisibleTab(windowId, {format, quality}, (result) => {
                    const e = chrome.runtime.lastError;
                    if (e) {
                        reject(new Error(e.message));
                    } else {
                        resolve(result);
                    }
                });
            });
            const image = await capture;
            await assertCurrentTab();
            return image;
        } finally {
            try {
                eventListeners.removeAllEventListeners();
            } finally {
                if (token !== null) {
                    const action = 'frontendClearAllVisibleOverride';
                    const params = {token};
                    try {
                        await this._sendMessageTabPromise(tabId, {action, params}, {frameId});
                    } catch (e) {
                        // NOP
                    }
                }
            }
        }
    }

    /**
     * @param {Pick<AnkiConnect, 'storeMediaFile'>} ankiConnect
     * @param {number} timestamp
     * @param {import('api').InjectAnkiNoteMediaDefinitionDetails} definitionDetails
     * @param {?import('api').InjectAnkiNoteMediaAudioDetails} audioDetails
     * @param {?import('api').InjectAnkiNoteMediaScreenshotDetails} screenshotDetails
     * @param {?import('api').InjectAnkiNoteMediaClipboardDetails} clipboardDetails
     * @param {import('api').InjectAnkiNoteMediaDictionaryMediaDetails[]} dictionaryMediaDetails
     * @returns {Promise<import('api').ApiReturn<'injectAnkiNoteMedia'>>}
     */
    async _injectAnkNoteMedia(ankiConnect, timestamp, definitionDetails, audioDetails, screenshotDetails, clipboardDetails, dictionaryMediaDetails) {
        let screenshotFileName = null;
        let clipboardImageFileName = null;
        let clipboardText = null;
        let audioFileName = null;
        const errors = [];

        try {
            if (screenshotDetails !== null) {
                screenshotFileName = await this._injectAnkiNoteScreenshot(ankiConnect, timestamp, screenshotDetails);
            }
        } catch (e) {
            errors.push(ExtensionError.serialize(e));
        }

        try {
            if (clipboardDetails !== null && clipboardDetails.image) {
                clipboardImageFileName = await this._injectAnkiNoteClipboardImage(ankiConnect, timestamp);
            }
        } catch (e) {
            errors.push(ExtensionError.serialize(e));
        }

        try {
            if (clipboardDetails !== null && clipboardDetails.text) {
                clipboardText = await this._clipboardReader.getText(false);
            }
        } catch (e) {
            errors.push(ExtensionError.serialize(e));
        }

        try {
            if (audioDetails !== null) {
                audioFileName = await this._injectAnkiNoteAudio(ankiConnect, timestamp, definitionDetails, audioDetails);
            }
        } catch (e) {
            errors.push(ExtensionError.serialize(e));
        }

        /** @type {import('api').InjectAnkiNoteDictionaryMediaResult[]} */
        let dictionaryMedia;
        try {
            let errors2;
            ({results: dictionaryMedia, errors: errors2} = await this._injectAnkiNoteDictionaryMedia(ankiConnect, timestamp, dictionaryMediaDetails));
            for (const error of errors2) {
                errors.push(ExtensionError.serialize(error));
            }
        } catch (e) {
            dictionaryMedia = [];
            errors.push(ExtensionError.serialize(e));
        }

        return {
            screenshotFileName,
            clipboardImageFileName,
            clipboardText,
            audioFileName,
            dictionaryMedia,
            errors: errors,
        };
    }

    /**
     * @param {Pick<AnkiConnect, 'storeMediaFile'>} ankiConnect
     * @param {number} timestamp
     * @param {import('api').InjectAnkiNoteMediaDefinitionDetails} definitionDetails
     * @param {import('api').InjectAnkiNoteMediaAudioDetails} details
     * @returns {Promise<?string>}
     */
    async _injectAnkiNoteAudio(ankiConnect, timestamp, definitionDetails, details) {
        if (definitionDetails.type !== 'term') { return null; }
        const {term, reading} = definitionDetails;
        if (term.length === 0 && reading.length === 0) { return null; }

        const {sources, preferredAudioIndex, idleTimeout, languageSummary, enableDefaultAudioSources} = details;
        let data;
        let contentType;
        try {
            ({data, contentType} = await this._audioDownloader.downloadTermAudio(
                sources,
                preferredAudioIndex,
                term,
                reading,
                idleTimeout,
                languageSummary,
                enableDefaultAudioSources,
            ));
        } catch (e) {
            const error = this._getAudioDownloadError(e);
            if (error !== null) { throw error; }
            // No audio
            log.logGenericError(e, 'log');
            return null;
        }

        let extension = contentType !== null ? getFileExtensionFromAudioMediaType(contentType) : null;
        if (extension === null) { extension = '.mp3'; }
        let fileName = await mediaFileNameHashOrTimestamp('yomitan_audio', data, extension, null, timestamp);
        fileName = fileName.replace(/\]/g, '');
        return await ankiConnect.storeMediaFile(fileName, data);
    }

    /**
     * @param {Pick<AnkiConnect, 'storeMediaFile'>} ankiConnect
     * @param {number} timestamp
     * @param {import('api').InjectAnkiNoteMediaScreenshotDetails} details
     * @returns {Promise<?string>}
     */
    async _injectAnkiNoteScreenshot(ankiConnect, timestamp, details) {
        const {tabId, frameId, format, quality} = details;
        const dataUrl = await this._getScreenshot(tabId, frameId, format, quality);

        const {mediaType, data} = this._getDataUrlInfo(dataUrl);
        const extension = getFileExtensionFromImageMediaType(mediaType);
        if (extension === null) {
            throw new Error('Unknown media type for screenshot image');
        }

        // Concurrent saves can share a timestamp while capturing different tabs.
        // Keep each screenshot distinct so AnkiConnect cannot replace another
        // note's image under the same media filename.
        const fileName = generateAnkiNoteMediaFileName('yomitan_browser_screenshot', extension, `${timestamp}_${crypto.randomUUID()}`);
        return await ankiConnect.storeMediaFile(fileName, data);
    }

    /**
     * @param {Pick<AnkiConnect, 'storeMediaFile'>} ankiConnect
     * @param {number} timestamp
     * @returns {Promise<?string>}
     */
    async _injectAnkiNoteClipboardImage(ankiConnect, timestamp) {
        const dataUrl = await this._clipboardReader.getImage();
        if (dataUrl === null) {
            return null;
        }

        const {mediaType, data} = this._getDataUrlInfo(dataUrl);
        const extension = getFileExtensionFromImageMediaType(mediaType);
        if (extension === null) {
            throw new Error('Unknown media type for clipboard image');
        }

        const fileName = dataUrl === this._ankiClipboardImageDataUrlCache && this._ankiClipboardImageFilenameCache ?
            this._ankiClipboardImageFilenameCache :
            generateAnkiNoteMediaFileNameWithUniqueTimestamp('yomitan_clipboard_image', extension, timestamp);

        const storedFileName = await ankiConnect.storeMediaFile(fileName, data);

        if (storedFileName !== null) {
            this._ankiClipboardImageDataUrlCache = dataUrl;
            this._ankiClipboardImageFilenameCache = storedFileName;
        }

        return storedFileName;
    }

    /**
     * @param {Pick<AnkiConnect, 'storeMediaFile'>} ankiConnect
     * @param {number} timestamp
     * @param {import('api').InjectAnkiNoteMediaDictionaryMediaDetails[]} dictionaryMediaDetails
     * @returns {Promise<{results: import('api').InjectAnkiNoteDictionaryMediaResult[], errors: unknown[]}>}
     */
    async _injectAnkiNoteDictionaryMedia(ankiConnect, timestamp, dictionaryMediaDetails) {
        const targets = [];
        const detailsList = [];
        /** @type {Map<string, {dictionary: string, path: string, media: ?import('dictionary-database').MediaDataStringContent}>} */
        const detailsMap = new Map();
        for (const {dictionary, path} of dictionaryMediaDetails) {
            const target = {dictionary, path};
            const details = {dictionary, path, media: null};
            const key = JSON.stringify(target);
            targets.push(target);
            detailsList.push(details);
            detailsMap.set(key, details);
        }
        const mediaList = await this._getNormalizedDictionaryDatabaseMedia(targets);

        for (const media of mediaList) {
            const {dictionary, path} = media;
            const key = JSON.stringify({dictionary, path});
            const details = detailsMap.get(key);
            if (typeof details === 'undefined' || details.media !== null) { continue; }
            details.media = media;
        }

        const errors = [];
        /** @type {import('api').InjectAnkiNoteDictionaryMediaResult[]} */
        const results = [];
        for (let i = 0, ii = detailsList.length; i < ii; ++i) {
            const {dictionary, path, media} = detailsList[i];
            let fileName = null;
            if (media !== null) {
                const {content, mediaType} = media;
                const extension = getFileExtensionFromImageMediaType(mediaType);
                fileName = await mediaFileNameHashOrTimestamp('yomitan_dictionary_media', content, extension, i, timestamp);
                try {
                    fileName = await ankiConnect.storeMediaFile(fileName, content);
                } catch (e) {
                    errors.push(e);
                    fileName = null;
                }
            }
            results.push({dictionary, path, fileName});
        }

        return {results, errors};
    }

    /**
     * @param {unknown} error
     * @returns {?ExtensionError}
     */
    _getAudioDownloadError(error) {
        if (error instanceof ExtensionError && typeof error.data === 'object' && error.data !== null) {
            const {errors} = /** @type {import('core').SerializableObject} */ (error.data);
            if (Array.isArray(errors)) {
                for (const errorDetail of errors) {
                    if (!(errorDetail instanceof Error)) { continue; }
                    if (errorDetail.name === 'AbortError') {
                        return this._createAudioDownloadError('Audio download was cancelled due to an idle timeout', 'audio-download-idle-timeout', errors);
                    }
                    if (!(errorDetail instanceof ExtensionError)) { continue; }
                    const {data} = errorDetail;
                    if (!(typeof data === 'object' && data !== null)) { continue; }
                    const {details} = /** @type {import('core').SerializableObject} */ (data);
                    if (!(typeof details === 'object' && details !== null)) { continue; }
                    const error3 = /** @type {import('core').SerializableObject} */ (details).error;
                    if (typeof error3 !== 'string') { continue; }
                    switch (error3) {
                        case 'net::ERR_FAILED':
                            // This is potentially an error due to the extension not having enough URL privileges.
                            // The message logged to the console looks like this:
                            //  Access to fetch at '<URL>' from origin 'chrome-extension://<ID>' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource. If an opaque response serves your needs, set the request's mode to 'no-cors' to fetch the resource with CORS disabled.
                            return this._createAudioDownloadError('Audio download failed due to possible extension permissions error', 'audio-download-failed-permissions-error', errors);
                        case 'net::ERR_CERT_DATE_INVALID': // Chrome
                        case 'Peer’s Certificate has expired.': // Firefox
                            // This error occurs when a server certificate expires.
                            return this._createAudioDownloadError('Audio download failed due to an expired server certificate', 'audio-download-failed-expired-server-certificate', errors);
                    }
                }
            }
        }
        return null;
    }

    /**
     * @param {string} message
     * @param {?string} issueId
     * @param {?(Error[])} errors
     * @returns {ExtensionError}
     */
    _createAudioDownloadError(message, issueId, errors) {
        const error = new ExtensionError(message);
        const hasErrors = Array.isArray(errors);
        const hasIssueId = (typeof issueId === 'string');
        if (hasErrors || hasIssueId) {
            /** @type {{errors?: import('core').SerializedError[], referenceUrl?: string}} */
            const data = {};
            error.data = {};
            if (hasErrors) {
                // Errors need to be serialized since they are passed to other frames
                data.errors = errors.map((e) => ExtensionError.serialize(e));
            }
            if (hasIssueId) {
                data.referenceUrl = `/issues.html#${issueId}`;
            }
            error.data = data;
        }
        return error;
    }

    /**
     * @param {string} dataUrl
     * @returns {{mediaType: string, data: string}}
     * @throws {Error}
     */
    _getDataUrlInfo(dataUrl) {
        const match = /^data:([^,]*?)(;base64)?,/.exec(dataUrl);
        if (match === null) {
            throw new Error('Invalid data URL');
        }

        let mediaType = match[1];
        if (mediaType.length === 0) { mediaType = 'text/plain'; }

        let data = dataUrl.substring(match[0].length);
        if (typeof match[2] === 'undefined') { data = btoa(data); }

        return {mediaType, data};
    }

    /**
     * @param {import('backend').DatabaseUpdateType} type
     * @param {import('backend').DatabaseUpdateCause} cause
     */
    async _triggerDatabaseUpdated(type, cause) {
        this._clearTextParseCache();
        if (type !== 'dictionary') {
            await Promise.resolve(this._translator.clearDatabaseCaches());
            this._sendApplicationDatabaseUpdated(type, cause);
            return;
        }
        try {
            // Imports already invalidate in their worker. Other mutations own a
            // separate obligation which survives notification coalescing and a
            // failed control RPC, even if a later update is an import.
            if (cause !== 'import') {
                this._dictionaryCacheInvalidationGeneration = (this._dictionaryCacheInvalidationGeneration ?? 0) + 1;
            }
            if ((this._dictionaryCacheInvalidationGeneration ?? 0) > (this._dictionaryCacheInvalidationCompletedGeneration ?? 0)) {
                await this._flushDictionaryCacheInvalidation();
            }
            if (this._dictionaryImportModeActive) {
                this._deferredDictionaryRefreshDuringImport = true;
                this._queueDeferredDatabaseUpdatedNotification(type, cause);
                reportDiagnostics('dictionary-refresh-deferred-during-import', {cause});
                return;
            }
            await this._refreshDictionaryDatabaseAfterUpdate({
                reuseActiveImportConnection: cause === 'import',
            });
        } catch (error) {
            this._deferredDictionaryRefreshDuringImport = true;
            this._queueDeferredDatabaseUpdatedNotification(type, cause);
            this._scheduleDictionaryRefreshRetry('database-update-refresh-failed');
            reportDiagnostics('dictionary-refresh-after-update-failed', {
                cause,
                pendingNotificationCount: this._pendingDatabaseUpdatedNotifications.length,
                error: `${error}`,
            });
            throw error;
        }
        this._sendApplicationDatabaseUpdated(type, cause);
    }

    /**
     * @returns {Promise<void>}
     */
    async _flushDictionaryCacheInvalidation() {
        const generation = this._dictionaryCacheInvalidationGeneration ?? 0;
        await Promise.resolve(this._translator.clearDatabaseCaches());
        // An older successful RPC cannot acknowledge a newer failed one.
        this._dictionaryCacheInvalidationCompletedGeneration = Math.max(
            this._dictionaryCacheInvalidationCompletedGeneration ?? 0,
            generation,
        );
    }

    /**
     * @param {import('backend').DatabaseUpdateType} type
     * @param {import('backend').DatabaseUpdateCause} cause
     * @returns {void}
     */
    _sendApplicationDatabaseUpdated(type, cause) {
        this._sendMessageAllTabsIgnoreResponse({action: 'applicationDatabaseUpdated', params: {type, cause}});
    }

    /**
     * @param {import('backend').DatabaseUpdateType} type
     * @param {import('backend').DatabaseUpdateCause} cause
     * @returns {void}
     */
    _queueDeferredDatabaseUpdatedNotification(type, cause) {
        this._databaseUpdatedNotificationGeneration = (this._databaseUpdatedNotificationGeneration ?? 0) + 1;
        const pendingNotifications = this._pendingDatabaseUpdatedNotifications;
        for (let i = pendingNotifications.length - 1; i >= 0; --i) {
            const pendingNotification = pendingNotifications[i];
            if (pendingNotification.type !== type) { continue; }
            pendingNotifications[i] = {type, cause};
            return;
        }
        pendingNotifications.push({type, cause});
    }

    /**
     * @param {string} reason
     * @returns {void}
     */
    _scheduleDictionaryRefreshRetry(reason) {
        if (this._dictionaryRefreshRetryTimer !== null) { return; }
        const retryIndex = Math.min(this._dictionaryRefreshRetryAttempt, DICTIONARY_REFRESH_RETRY_DELAYS_MS.length - 1);
        const delayMs = DICTIONARY_REFRESH_RETRY_DELAYS_MS[retryIndex];
        ++this._dictionaryRefreshRetryAttempt;
        reportDiagnostics('dictionary-refresh-retry-scheduled', {
            reason,
            delayMs,
            attempt: this._dictionaryRefreshRetryAttempt,
            pendingNotificationCount: this._pendingDatabaseUpdatedNotifications.length,
        });
        this._dictionaryRefreshRetryTimer = setTimeout(() => {
            this._dictionaryRefreshRetryTimer = null;
            if (this._dictionaryImportModeActive) {
                this._scheduleDictionaryRefreshRetry('retry-deferred-during-active-import');
                return;
            }
            void this._setDictionaryImportMode(false).catch((error) => {
                reportDiagnostics('dictionary-refresh-retry-failed', {
                    reason,
                    attempt: this._dictionaryRefreshRetryAttempt,
                    pendingNotificationCount: this._pendingDatabaseUpdatedNotifications.length,
                    error: `${error}`,
                });
                if (this._deferredDictionaryRefreshDuringImport || this._pendingDatabaseUpdatedNotifications.length > 0) {
                    this._scheduleDictionaryRefreshRetry('retry-failed');
                }
            });
        }, delayMs);
    }

    /**
     * @returns {void}
     */
    _clearDictionaryRefreshRetry() {
        if (this._dictionaryRefreshRetryTimer !== null) {
            clearTimeout(this._dictionaryRefreshRetryTimer);
            this._dictionaryRefreshRetryTimer = null;
        }
        this._dictionaryRefreshRetryAttempt = 0;
    }

    /**
     * Legacy fallback for direct database instances paired with an offscreen translator.
     * DictionaryDatabaseProxy.refreshConnection already refreshes the offscreen runtime.
     * @returns {Promise<void>}
     */
    async _refreshOffscreenDictionaryRuntimeAfterUpdate() {
        if (this._offscreen === null) {
            return;
        }
        try {
            await this._offscreen.sendMessagePromise({action: 'databaseRefreshOffscreen'});
        } catch (error) {
            reportDiagnostics('dictionary-offscreen-refresh-after-update-failed', {
                action: 'databaseRefreshOffscreen',
                error: toError(error).message,
            });
            return;
        }
        try {
            await this._offscreen.sendMessagePromise({action: 'clearDatabaseCachesOffscreen'});
        } catch (error) {
            reportDiagnostics('dictionary-offscreen-refresh-after-update-failed', {
                action: 'clearDatabaseCachesOffscreen',
                error: toError(error).message,
            });
        }
    }

    /**
     * Reloads the background dictionary DB connection so updates performed in
     * worker/offscreen contexts become visible to lookup queries.
     * @returns {Promise<void>}
     * @param {{reuseActiveImportConnection?: boolean}} [options]
     */
    async _refreshDictionaryDatabaseAfterUpdate({reuseActiveImportConnection = false} = {}) {
        this._dictionaryMaintenanceRevision = (this._dictionaryMaintenanceRevision ?? 0) + 1;
        this._dictionaryRefreshActiveCount = (this._dictionaryRefreshActiveCount ?? 0) + 1;
        try {
            await this._runDictionaryDatabaseRefresh(reuseActiveImportConnection);
        } finally {
            --this._dictionaryRefreshActiveCount;
        }
    }

    /**
     * @param {boolean} reuseActiveImportConnection
     * @returns {Promise<void>}
     */
    async _runDictionaryDatabaseRefresh(reuseActiveImportConnection) {
        if (this._dictionaryImportModeActive) {
            this._deferredDictionaryRefreshDuringImport = true;
            return;
        }
        const dictionaryDatabase = this._dictionaryDatabase;
        const adoptCurrentConnectionMethod = /** @type {unknown} */ (
            Reflect.get(dictionaryDatabase, 'adoptCurrentConnectionAfterImport')
        );
        if (reuseActiveImportConnection && typeof adoptCurrentConnectionMethod === 'function') {
            try {
                await /** @type {() => Promise<void>} */ (adoptCurrentConnectionMethod).call(dictionaryDatabase);
                this._clearTextParseCache();
                reportDiagnostics('dictionary-import-connection-adopted', {});
                log.log('[ImportTiming] dictionary refresh reused active import connection');
                this._warmEnabledDictionaryLookupCaches('dictionary-import-connection-adopted');
                return;
            } catch (error) {
                reportDiagnostics('dictionary-import-connection-adoption-failed', {
                    error: `${error}`,
                });
                log.log(`[ImportTiming] dictionary refresh active-connection adoption failed: ${error}`);
            }
        } else if (reuseActiveImportConnection) {
            log.log('[ImportTiming] dictionary refresh active-connection adoption unsupported');
        }
        const refreshConnectionMethod = /** @type {unknown} */ (Reflect.get(dictionaryDatabase, 'refreshConnection'));
        let rerunRefresh = false;
        do {
            rerunRefresh = false;
            if (this._dictionaryRefreshPromise !== null) {
                this._dictionaryRefreshQueued = true;
                await this._dictionaryRefreshPromise;
                continue;
            }
            if (typeof refreshConnectionMethod === 'function') {
                this._dictionaryRefreshPromise = /** @type {() => Promise<void>} */ (refreshConnectionMethod).call(dictionaryDatabase);
                try {
                    await this._dictionaryRefreshPromise;
                } finally {
                    this._dictionaryRefreshPromise = null;
                    rerunRefresh = this._dictionaryRefreshQueued;
                    this._dictionaryRefreshQueued = false;
                }
                continue;
            }
            if (!(
                'isPrepared' in dictionaryDatabase &&
                typeof dictionaryDatabase.isPrepared === 'function' &&
                dictionaryDatabase.isPrepared()
            )) {
                await this._refreshOffscreenDictionaryRuntimeAfterUpdate();
                rerunRefresh = this._dictionaryRefreshQueued;
                this._dictionaryRefreshQueued = false;
                continue;
            }
            const refreshOffscreenPromise = this._refreshOffscreenDictionaryRuntimeAfterUpdate();
            this._dictionaryRefreshPromise = (async () => {
                if ('close' in dictionaryDatabase && typeof dictionaryDatabase.close === 'function') {
                    await dictionaryDatabase.close();
                }
                await dictionaryDatabase.prepare();
            })();
            try {
                await Promise.all([refreshOffscreenPromise, this._dictionaryRefreshPromise]);
            } finally {
                this._dictionaryRefreshPromise = null;
                rerunRefresh = this._dictionaryRefreshQueued;
                this._dictionaryRefreshQueued = false;
            }
        } while (rerunRefresh);
        this._clearTextParseCache();
        this._warmEnabledDictionaryLookupCaches(
            reuseActiveImportConnection ? 'dictionary-post-import-refresh' : 'dictionary-refresh-after-update',
        );
    }

    /**
     * @returns {Promise<boolean>}
     */
    async _hasInstalledDictionaries() {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        const dictionaryInfo = await this._dictionaryDatabase.getDictionaryInfo();
        return Array.isArray(dictionaryInfo) && dictionaryInfo.length > 0;
    }

    /**
     * @param {string} dictionaryTitle
     * @param {import('dictionary-database').DictionaryTermProbe} probe
     * @returns {Promise<boolean>}
     */
    async _probeDictionaryVisibilityDirect(dictionaryTitle, probe) {
        const candidates = [...new Set([probe.expression, probe.reading].filter((value) => value.length > 0))];
        if (candidates.length === 0) { return false; }
        const dictionarySet = new Set([dictionaryTitle]);
        const entries = await this._dictionaryDatabase.findTermsBulk(candidates, dictionarySet, 'exact');
        return entries.some((entry) => (
            entry.dictionary === dictionaryTitle &&
            (
                candidates.includes(entry.term) ||
                candidates.includes(entry.reading)
            )
        ));
    }

    /**
     * @param {string} dictionaryTitle
     * @param {import('dictionary-database').DictionaryTermProbe} probe
     * @param {import('settings').ProfileOptions} options
     * @returns {Promise<boolean>}
     */
    async _probeDictionaryVisibilityTranslator(dictionaryTitle, probe, options) {
        const enabledDictionary = options.dictionaries.find((dictionary) => dictionary.name === dictionaryTitle);
        /** @type {import('translation').TermEnabledDictionaryMap} */
        const enabledDictionaryMap = new Map();
        enabledDictionaryMap.set(dictionaryTitle, {
            index: 0,
            alias: typeof enabledDictionary?.alias === 'string' ? enabledDictionary.alias : dictionaryTitle,
            allowSecondarySearches: typeof enabledDictionary?.allowSecondarySearches === 'boolean' ? enabledDictionary.allowSecondarySearches : false,
            partsOfSpeechFilter: typeof enabledDictionary?.partsOfSpeechFilter === 'boolean' ? enabledDictionary.partsOfSpeechFilter : true,
            useDeinflections: typeof enabledDictionary?.useDeinflections === 'boolean' ? enabledDictionary.useDeinflections : true,
        });
        const findTermsOptions = this._getTranslatorFindTermsOptions('split', {
            matchType: 'exact',
            deinflect: false,
            primaryReading: probe.reading,
        }, options);
        findTermsOptions.enabledDictionaryMap = enabledDictionaryMap;
        findTermsOptions.mainDictionary = dictionaryTitle;
        findTermsOptions.excludeDictionaryDefinitions = null;
        const searchText = probe.expression.length > 0 ? probe.expression : probe.reading;
        if (searchText.length === 0) { return false; }
        const {dictionaryEntries} = await this._translator.findTerms('split', searchText, findTermsOptions);
        return dictionaryEntries.length > 0;
    }

    /**
     * @param {string} dictionaryTitle
     * @param {boolean} requireEnabledForActiveProfile
     * @returns {Promise<import('api').ApiReturn<'verifyDictionaryVisibility'>>}
     */
    async _verifyDictionaryVisibilityInternal(dictionaryTitle, requireEnabledForActiveProfile) {
        const normalizedTitle = typeof dictionaryTitle === 'string' ? dictionaryTitle : '';
        if (normalizedTitle.length === 0) {
            return {
                ok: false,
                dictionaryTitle: normalizedTitle,
                installed: false,
                enabled: false,
                counts: null,
                probe: null,
                directMatch: false,
                translatorMatch: false,
                reason: 'missing-dictionary-title',
            };
        }
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        const [dictionaryInfo, dictionaryCounts] = await Promise.all([
            this._dictionaryDatabase.getDictionaryInfo(),
            this._dictionaryDatabase.getDictionaryCounts([normalizedTitle], false),
        ]);
        const installed = dictionaryInfo.some((dictionary) => dictionary.title === normalizedTitle);
        const counts = Array.isArray(dictionaryCounts.counts) && dictionaryCounts.counts.length > 0 ? dictionaryCounts.counts[0] : null;
        const options = this._getProfileOptions({current: true}, false);
        const {enabledDictionaryMap} = this._getTranslatorPreparedProfileOptions(options);
        const enabled = !requireEnabledForActiveProfile || enabledDictionaryMap.has(normalizedTitle);
        const termCount = typeof counts?.terms === 'number' ? counts.terms : 0;
        const requiresTermProbe = termCount > 0;
        const probe = (installed && requiresTermProbe) ? await this._dictionaryDatabase.getDictionaryTermProbe(normalizedTitle) : null;
        const directMatch = (probe !== null && requiresTermProbe) ? await this._probeDictionaryVisibilityDirect(normalizedTitle, probe) : !requiresTermProbe;
        const translatorMatch = (
            !requireEnabledForActiveProfile ?
                directMatch :
                ((probe !== null && directMatch && requiresTermProbe) ? await this._probeDictionaryVisibilityTranslator(normalizedTitle, probe, options) : !requiresTermProbe)
        );
        let reason = null;
        if (!installed) {
            reason = 'dictionary-not-installed';
        } else if (counts === null) {
            reason = 'dictionary-counts-missing';
        } else if (requiresTermProbe && probe === null) {
            reason = 'dictionary-probe-missing';
        } else if (requiresTermProbe && !directMatch) {
            reason = 'dictionary-direct-lookup-missing';
        } else if (requiresTermProbe && !translatorMatch) {
            reason = 'dictionary-translator-lookup-missing';
        }
        return {
            ok: reason === null,
            dictionaryTitle: normalizedTitle,
            installed,
            enabled,
            counts,
            probe,
            directMatch,
            translatorMatch,
            reason,
        };
    }

    /**
     * @returns {Promise<void>}
     */
    async _reconcileInstalledDictionaryVisibilityStartup() {
        if (this._options === null) {
            reportDiagnostics('dictionary-startup-visibility-reconcile-skipped', {
                reason: 'options-unavailable',
            });
            return;
        }
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        const options = this._getProfileOptions({current: true}, false);
        const enabledTitles = options.dictionaries
            .filter((dictionary) => dictionary.enabled)
            .map((dictionary) => dictionary.name)
            .filter((value, index, array) => value.length > 0 && array.indexOf(value) === index);
        if (enabledTitles.length === 0) {
            reportDiagnostics('dictionary-startup-visibility-reconcile-summary', {
                checkedCount: 0,
                refreshed: false,
                failedBeforeRefresh: [],
                failedAfterRefresh: [],
            });
            return;
        }
        /** @type {string[]} */
        const failedBeforeRefresh = [];
        for (const title of enabledTitles) {
            const result = await this._verifyDictionaryVisibilityInternal(title, true);
            if (!result.ok) {
                failedBeforeRefresh.push(title);
            }
        }
        /** @type {string[]} */
        const failedAfterRefresh = [];
        let refreshed = false;
        if (failedBeforeRefresh.length > 0) {
            refreshed = true;
            await this._refreshDictionaryDatabaseAfterUpdate();
            for (const title of enabledTitles) {
                const result = await this._verifyDictionaryVisibilityInternal(title, true);
                if (!result.ok) {
                    failedAfterRefresh.push(title);
                }
            }
        }
        reportDiagnostics('dictionary-startup-visibility-reconcile-summary', {
            checkedCount: enabledTitles.length,
            checkedTitles: enabledTitles,
            refreshed,
            failedBeforeRefresh,
            failedAfterRefresh,
        });
        this._warmEnabledDictionaryLookupCaches('startup-visibility-reconcile');
    }

    /**
     * @param {string} reason
     * @returns {void}
     */
    _warmEnabledDictionaryLookupCaches(reason) {
        if (this._options === null) {
            return;
        }
        if (reason === 'settings-enabled-dictionaries-changed' && this._dictionaryImportModeActive) {
            reportDiagnostics('dictionary-lookup-cache-warm-deferred-during-import', {reason});
            return;
        }
        if (this._dictionaryLookupWarmPromise !== null) {
            if (reason === 'settings-enabled-dictionaries-changed' && this._dictionaryLookupWarmDelayResolve !== null) {
                if (this._dictionaryLookupWarmDelayTimer !== null) {
                    clearTimeout(this._dictionaryLookupWarmDelayTimer);
                    this._dictionaryLookupWarmDelayTimer = null;
                }
                this._dictionaryLookupWarmQueuedReason = null;
                const resolve = this._dictionaryLookupWarmDelayResolve;
                this._dictionaryLookupWarmDelayResolve = null;
                resolve();
                return;
            }
            this._dictionaryLookupWarmQueuedReason = reason;
            return;
        }
        const isPostImportWarm = (
            reason === 'dictionary-import-connection-adopted' ||
            reason === 'dictionary-post-import-refresh'
        );
        const delayMs = isPostImportWarm ? POST_IMPORT_LOOKUP_WARM_DELAY_MS : 0;
        if (delayMs > 0) {
            reportDiagnostics('dictionary-lookup-cache-warm-delay-scheduled', {reason, delayMs});
        }
        const getEnabledTitles = () => this._getProfileOptions({current: true}, false).dictionaries
            .filter((dictionary) => dictionary.enabled)
            .map((dictionary) => dictionary.name)
            .filter((value, index, array) => value.length > 0 && array.indexOf(value) === index);
        if (getEnabledTitles().length === 0) { return; }
        /** @type {number|null} */
        let startedAt = null;
        /** @type {string[]} */
        let warmedDictionaryTitles = [];
        this._dictionaryMaintenanceRevision = (this._dictionaryMaintenanceRevision ?? 0) + 1;
        const warmPromise = (async () => {
            if (delayMs > 0) {
                /** @type {Promise<void>} */
                const delay = new Promise((resolve) => {
                    this._dictionaryLookupWarmDelayResolve = resolve;
                    this._dictionaryLookupWarmDelayTimer = setTimeout(() => {
                        this._dictionaryLookupWarmDelayTimer = null;
                        this._dictionaryLookupWarmDelayResolve = null;
                        resolve();
                    }, delayMs);
                });
                await delay;
            }
            if (this._dictionaryImportModeActive) {
                reportDiagnostics('dictionary-lookup-cache-warm-skipped-during-import', {reason});
                return;
            }
            await this._awaitDictionaryRefreshSettled();
            await this._ensureDictionaryDatabaseReady();
            if (this._dictionaryImportModeActive) {
                reportDiagnostics('dictionary-lookup-cache-warm-skipped-during-import', {reason});
                return;
            }
            warmedDictionaryTitles = getEnabledTitles();
            if (warmedDictionaryTitles.length === 0) { return; }
            startedAt = safePerformance.now();
            const warmMethod = /** @type {unknown} */ (Reflect.get(this._dictionaryDatabase, 'warmTermLookupCaches'));
            if (typeof warmMethod !== 'function') { return; }
            await /** @type {(dictionaryNames: string[]) => Promise<void>} */ (warmMethod).call(this._dictionaryDatabase, warmedDictionaryTitles);
        })();
        this._dictionaryLookupWarmPromise = warmPromise;
        warmPromise
            .then(() => {
                reportDiagnostics('dictionary-lookup-cache-warm-summary', {
                    reason,
                    dictionaryNames: warmedDictionaryTitles,
                    elapsedMs: startedAt === null ? null : safePerformance.now() - startedAt,
                });
            })
            .catch((error) => {
                reportDiagnostics('dictionary-lookup-cache-warm-error', {
                    reason,
                    dictionaryNames: warmedDictionaryTitles,
                    error: `${error}`,
                });
            })
            .finally(() => {
                if (this._dictionaryLookupWarmPromise !== warmPromise) { return; }
                if (this._dictionaryLookupWarmDelayTimer !== null) {
                    clearTimeout(this._dictionaryLookupWarmDelayTimer);
                    this._dictionaryLookupWarmDelayTimer = null;
                }
                this._dictionaryLookupWarmDelayResolve = null;
                this._dictionaryLookupWarmPromise = null;
                const queuedReason = this._dictionaryLookupWarmQueuedReason;
                this._dictionaryLookupWarmQueuedReason = null;
                if (queuedReason !== null) {
                    this._warmEnabledDictionaryLookupCaches(queuedReason);
                }
            });
    }

    /**
     * @param {import('settings').Options|null} options
     * @returns {string[]}
     */
    _getCurrentProfileEnabledDictionaryNames(options) {
        if (options === null) { return []; }
        const {profiles, profileCurrent} = options;
        const profile = Array.isArray(profiles) ? profiles[profileCurrent] : null;
        const dictionaries = Array.isArray(profile?.options?.dictionaries) ? profile.options.dictionaries : [];
        return dictionaries
            .filter((dictionary) => dictionary.enabled)
            .map((dictionary) => dictionary.name)
            .filter((value, index, array) => value.length > 0 && array.indexOf(value) === index)
            .sort();
    }

    /**
     * @param {string[]} a
     * @param {string[]} b
     * @returns {boolean}
     */
    _areStringArraysEqual(a, b) {
        if (a.length !== b.length) { return false; }
        for (let i = 0, ii = a.length; i < ii; ++i) {
            if (a[i] !== b[i]) { return false; }
        }
        return true;
    }

    /**
     * Persist a staged snapshot, then publish it atomically to read APIs.
     * Call only from _runOptionsMutation so saves cannot overlap.
     * @param {string} source
     * @param {import('settings').Options} options
     */
    async _saveOptions(source, options) {
        await this._optionsUtil.save(options);
        this._options = options;
        this._clearProfileConditionsSchemaCache();
        // Persistence has committed. A runtime notification failure must not
        // roll back memory to disagree with the stored settings.
        try {
            this._applyOptions(source);
        } catch (error) {
            try { log.error(error); } catch (_) { /* Persistence is already committed. */ }
        }
    }

    /**
     * Removes dictionary option entries that no longer correspond to installed dictionaries.
     * This keeps profile settings in sync with startup cleanup that removes incomplete imports.
     * @param {?Error} [dictionaryStartupError]
     * @returns {Promise<{
     *   skipped: boolean,
     *   reason: string,
     *   message?: string,
     *   removedEntryCount: number,
     *   removedNames: string[],
     *   affectedProfiles: number,
     *   installedCount: number,
     *   mainDictionaryResets: number,
     *   sortFrequencyDictionaryResets: number
     * }>}
     */
    async _pruneStaleProfileDictionaryOptions(dictionaryStartupError = null) {
        const options = this._options;
        if (options === null) {
            return {
                skipped: true,
                reason: 'options-unavailable',
                removedEntryCount: 0,
                removedNames: [],
                affectedProfiles: 0,
                installedCount: 0,
                mainDictionaryResets: 0,
                sortFrequencyDictionaryResets: 0,
            };
        }

        /** @type {import('dictionary-importer').Summary[]} */
        let dictionaryInfo;
        try {
            if (dictionaryStartupError !== null) { throw dictionaryStartupError; }
            await this._ensureDictionaryDatabaseReady();
            dictionaryInfo = await this._dictionaryDatabase.getDictionaryInfo();
        } catch (e) {
            const error = e instanceof Error ? e : new Error(String(e));
            const summary = {
                skipped: true,
                reason: 'dictionary-info-failed',
                message: error.message,
                removedEntryCount: 0,
                removedNames: [],
                affectedProfiles: 0,
                installedCount: 0,
                mainDictionaryResets: 0,
                sortFrequencyDictionaryResets: 0,
            };
            reportDiagnostics('dictionary-options-prune-startup-skipped', summary);
            log.warn(`Skipping startup dictionary options pruning; dictionary info unavailable: ${error.message}`);
            return summary;
        }

        /** @type {Set<string>} */
        const installedDictionaryNames = new Set();
        for (const dictionary of dictionaryInfo) {
            if (typeof dictionary?.title === 'string' && dictionary.title.length > 0) {
                installedDictionaryNames.add(dictionary.title);
            }
        }

        // Storage cutover can outlive the settings page which migrates its
        // preferences. Recover only an unambiguous, completed update receipt;
        // never infer replacement from similar display titles.
        const replacements = getCompletedDictionaryReplacements(dictionaryInfo);
        /** @type {Map<string, {previous: string, styles: string}>} */
        const styleUpdates = new Map();
        for (const info of dictionaryInfo) {
            if (!info.previousStylesDigest || !hasStyleReplacementReceipt(info)) { continue; }
            const previous = await findPreviousDictionaryStyles(options.profiles, info.title, info.previousStylesDigest, info.styles);
            if (previous !== null) { styleUpdates.set(info.title, {previous, styles: info.styles}); }
        }
        // Conflicting receipts do not authorize choosing a dictionary or
        // deleting the source preferences. Leave them for explicit resolution.
        const ambiguousReplacementNames = new Set([...replacements].filter(([, candidates]) => candidates.length !== 1).map(([name]) => name));
        const retainDictionaryName = (/** @type {string} */ name) => installedDictionaryNames.has(name) || ambiguousReplacementNames.has(name);

        /** @type {string[]} */
        const removedDictionaryNames = [];
        /** @type {number} */
        let affectedProfiles = 0;
        /** @type {number} */
        let mainDictionaryResets = 0;
        /** @type {number} */
        let sortFrequencyDictionaryResets = 0;
        for (const profile of options.profiles) {
            let profileChanged = false;
            for (const [sourceName, candidates] of replacements) {
                if (candidates.length !== 1) { continue; }
                const replacement = candidates[0];
                // Reuse normal replacement semantics for aliases, occurrence
                // order, newer target preferences, and generated Anki markers.
                profileChanged = this._modifySetting({
                    action: 'replaceDictionaryName',
                    scope: 'global',
                    optionsContext: null,
                    profileId: profile.id,
                    sourceName,
                    name: replacement.title,
                    styles: replacement.styles,
                }, installedDictionaryNames) === true || profileChanged;
                for (const selector of /** @type {const} */ (['mainDictionary', 'sortFrequencyDictionary', 'popupBlurByFrequencyDictionary'])) {
                    profileChanged = this._modifySetting({
                        action: 'setDictionarySelector',
                        scope: 'global',
                        optionsContext: null,
                        profileId: profile.id,
                        selector,
                        expectedValue: sourceName,
                        value: replacement.title,
                    }, installedDictionaryNames) === true || profileChanged;
                }
            }
            const dictionaries = profile.options.dictionaries;
            const nextDictionaries = dictionaries.filter((dictionary) => retainDictionaryName(dictionary.name));
            if (nextDictionaries.length !== dictionaries.length) {
                profile.options.dictionaries = nextDictionaries;
                profileChanged = true;
            }
            for (const dictionary of dictionaries) {
                const update = styleUpdates.get(dictionary.name);
                if (update && (dictionary.styles ?? '') === update.previous) {
                    dictionary.styles = update.styles;
                    profileChanged = true;
                }
                if (!retainDictionaryName(dictionary.name)) {
                    removedDictionaryNames.push(dictionary.name);
                }
            }

            if (typeof profile.options.general.mainDictionary === 'string' && profile.options.general.mainDictionary.length > 0) {
                const mainDictionary = profile.options.general.mainDictionary;
                if (!retainDictionaryName(mainDictionary)) {
                    profile.options.general.mainDictionary = '';
                    mainDictionaryResets += 1;
                    profileChanged = true;
                }
            }

            if (typeof profile.options.general.sortFrequencyDictionary === 'string' && profile.options.general.sortFrequencyDictionary.length > 0) {
                const sortFrequencyDictionary = profile.options.general.sortFrequencyDictionary;
                if (!retainDictionaryName(sortFrequencyDictionary)) {
                    profile.options.general.sortFrequencyDictionary = null;
                    sortFrequencyDictionaryResets += 1;
                    profileChanged = true;
                }
            }

            const blurDictionary = profile.options.general.popupBlurByFrequencyDictionary;
            if (typeof blurDictionary === 'string' && !retainDictionaryName(blurDictionary)) {
                profile.options.general.popupBlurByFrequencyDictionary = null;
                profileChanged = true;
            }

            if (profileChanged) {
                affectedProfiles += 1;
            }
        }

        const removedNames = [...new Set(removedDictionaryNames)].sort((a, b) => a.localeCompare(b));
        const summary = {
            skipped: false,
            reason: 'completed',
            removedEntryCount: removedDictionaryNames.length,
            removedNames,
            affectedProfiles,
            installedCount: installedDictionaryNames.size,
            mainDictionaryResets,
            sortFrequencyDictionaryResets,
        };

        if (affectedProfiles === 0) {
            reportDiagnostics('dictionary-options-prune-startup-summary', summary);
            return summary;
        }

        await this._optionsUtil.save(options);
        this._clearProfileConditionsSchemaCache();
        reportDiagnostics('dictionary-options-prune-startup-summary', summary);
        log.warn(
            `Pruned ${String(removedDictionaryNames.length)} stale dictionary option entries from ` +
            `${String(affectedProfiles)} profile(s).`,
        );
        if (mainDictionaryResets > 0 || sortFrequencyDictionaryResets > 0) {
            log.warn(
                `Reset stale dictionary selectors (main=${String(mainDictionaryResets)}, ` +
                `sortFrequency=${String(sortFrequencyDictionaryResets)}).`,
            );
        }
        return summary;
    }

    /**
     * @param {Record<string, unknown>} dictionaryOptionsPruneSummary
     * @returns {Promise<void>}
     */
    async _captureStartupCleanupDiagnostics(dictionaryOptionsPruneSummary) {
        const dictionaryDatabase = this._dictionaryDatabase;
        /** @type {Record<string, unknown>|null} */
        let dictionaryStartupCleanupSummary = null;
        /** @type {Record<string, unknown>|null} */
        let dictionaryTermRecordIntegritySummary = null;
        /** @type {Record<string, unknown>|null} */
        let dictionaryOpenStorageDiagnostics = null;
        /** @type {boolean|null} */
        let dictionaryUsesFallbackStorage = null;

        const getStartupCleanupIncompleteImportsSummary = /** @type {unknown} */ (
            Reflect.get(dictionaryDatabase, 'getStartupCleanupIncompleteImportsSummary')
        );
        if (typeof getStartupCleanupIncompleteImportsSummary === 'function') {
            const value = /** @type {unknown} */ (getStartupCleanupIncompleteImportsSummary.call(dictionaryDatabase));
            if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                dictionaryStartupCleanupSummary = /** @type {Record<string, unknown>} */ (value);
            }
        }

        const getStartupCleanupMissingTermRecordShardsSummary = /** @type {unknown} */ (
            Reflect.get(dictionaryDatabase, 'getStartupCleanupMissingTermRecordShardsSummary')
        );
        if (typeof getStartupCleanupMissingTermRecordShardsSummary === 'function') {
            const value = /** @type {unknown} */ (getStartupCleanupMissingTermRecordShardsSummary.call(dictionaryDatabase));
            if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                dictionaryTermRecordIntegritySummary = /** @type {Record<string, unknown>} */ (value);
            }
        }

        const getOpenStorageDiagnostics = /** @type {unknown} */ (
            Reflect.get(dictionaryDatabase, 'getOpenStorageDiagnostics')
        );
        if (typeof getOpenStorageDiagnostics === 'function') {
            const value = /** @type {unknown} */ (getOpenStorageDiagnostics.call(dictionaryDatabase));
            if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                dictionaryOpenStorageDiagnostics = /** @type {Record<string, unknown>} */ (value);
            }
        }

        const usesFallbackStorage = /** @type {unknown} */ (
            Reflect.get(dictionaryDatabase, 'usesFallbackStorage')
        );
        if (typeof usesFallbackStorage === 'function') {
            const value = /** @type {unknown} */ (usesFallbackStorage.call(dictionaryDatabase));
            if (typeof value === 'boolean') {
                dictionaryUsesFallbackStorage = value;
            }
        }

        const snapshot = {
            createdAtIso: new Date().toISOString(),
            dictionaryOptionsPruneStartupSummary: dictionaryOptionsPruneSummary,
            dictionaryStartupCleanupSummary,
            dictionaryTermRecordIntegritySummary,
            dictionaryOpenStorageDiagnostics,
            dictionaryUsesFallbackStorage,
        };
        this._startupDiagnosticsSnapshot = snapshot;
        await this._storeStartupDiagnosticsSnapshot(snapshot);
    }

    /**
     * @param {Record<string, unknown>} snapshot
     * @returns {Promise<void>}
     */
    async _storeStartupDiagnosticsSnapshot(snapshot) {
        const localStorageArea = chrome.storage?.local;
        if (!isObjectNotArray(localStorageArea) || typeof localStorageArea.set !== 'function') {
            return;
        }
        try {
            await new Promise((resolve, reject) => {
                localStorageArea.set({[STARTUP_DIAGNOSTICS_STORAGE_KEY]: snapshot}, () => {
                    const runtimeError = chrome.runtime.lastError;
                    if (runtimeError) {
                        reject(new Error(runtimeError.message || 'storage.local.set failed'));
                        return;
                    }
                    resolve(void 0);
                });
            });
        } catch (_) {
            // Best effort startup diagnostics snapshot persistence.
        }
    }

    /**
     * @param {?Error} [dictionaryStartupError]
     * @returns {Promise<void>}
     */
    async _reportStartupHealthCheck(dictionaryStartupError = null) {
        const dictionaryDatabase = this._dictionaryDatabase;
        const isPreparedValue = /** @type {unknown} */ (Reflect.get(dictionaryDatabase, 'isPrepared'));
        let dbOpened = null;
        if (typeof isPreparedValue === 'function') {
            const value = /** @type {unknown} */ (isPreparedValue.call(dictionaryDatabase));
            if (typeof value === 'boolean') {
                dbOpened = value;
            }
        }
        const usesFallbackStorageValue = /** @type {unknown} */ (Reflect.get(dictionaryDatabase, 'usesFallbackStorage'));
        let usesFallbackStorage = null;
        if (typeof usesFallbackStorageValue === 'function') {
            const value = /** @type {unknown} */ (usesFallbackStorageValue.call(dictionaryDatabase));
            if (typeof value === 'boolean') {
                usesFallbackStorage = value;
            }
        }
        const getOpenStorageDiagnosticsValue = /** @type {unknown} */ (Reflect.get(dictionaryDatabase, 'getOpenStorageDiagnostics'));
        let openStorageDiagnostics = null;
        if (typeof getOpenStorageDiagnosticsValue === 'function') {
            const value = /** @type {unknown} */ (getOpenStorageDiagnosticsValue.call(dictionaryDatabase));
            if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                openStorageDiagnostics = value;
            }
        }
        let opfsReady = null;
        if (typeof openStorageDiagnostics === 'object' && openStorageDiagnostics !== null && !Array.isArray(openStorageDiagnostics)) {
            const mode = /** @type {unknown} */ (Reflect.get(openStorageDiagnostics, 'mode'));
            if (typeof mode === 'string') {
                // An unrecognized or failed storage mode is not evidence of readiness.
                opfsReady = (mode === 'opfs-sahpool');
            }
        }
        if (usesFallbackStorage === true || dictionaryStartupError !== null) {
            opfsReady = false;
        }

        let installedDictionaryCount = null;
        let installedDictionaryError = null;
        try {
            if (dictionaryStartupError !== null) { throw dictionaryStartupError; }
            const getDictionaryInfoValue = /** @type {unknown} */ (Reflect.get(dictionaryDatabase, 'getDictionaryInfo'));
            if (typeof getDictionaryInfoValue === 'function') {
                const dictionaryInfo = /** @type {unknown} */ (await getDictionaryInfoValue.call(dictionaryDatabase));
                if (Array.isArray(dictionaryInfo)) {
                    installedDictionaryCount = dictionaryInfo.length;
                }
            }
        } catch (e) {
            installedDictionaryError = e instanceof Error ? e.message : String(e);
        }

        let recommendedFeedLoaded = null;
        let recommendedFeedLanguageCount = null;
        let recommendedFeedError = null;
        try {
            const response = await fetch('/data/recommended-dictionaries.json', {
                method: 'GET',
                cache: 'no-store',
                credentials: 'omit',
                redirect: 'follow',
                referrerPolicy: 'no-referrer',
            });
            if (!response.ok) {
                throw new Error(`HTTP ${String(response.status)}`);
            }
            const data = /** @type {unknown} */ (await readResponseJson(response));
            if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
                recommendedFeedLoaded = true;
                recommendedFeedLanguageCount = Object.keys(/** @type {Record<string, unknown>} */ (data)).length;
            } else {
                recommendedFeedLoaded = false;
                recommendedFeedError = 'invalid-feed-format';
            }
        } catch (e) {
            recommendedFeedLoaded = false;
            recommendedFeedError = e instanceof Error ? e.message : String(e);
        }

        reportDiagnostics('startup-health-check', {
            browser: this._environment.getInfo().browser,
            dbOpened,
            opfsReady,
            usesFallbackStorage,
            openStorageDiagnostics,
            installedDictionaryCount,
            installedDictionaryError,
            recommendedFeedLoaded,
            recommendedFeedLanguageCount,
            recommendedFeedError,
            startupDiagnosticsSnapshot: this._startupDiagnosticsSnapshot,
        });
    }

    /**
     * Creates an options object for use with `Translator.findTerms`.
     * @param {import('translator').FindTermsMode} mode The display mode for the dictionary entries.
     * @param {import('api').FindTermsDetails} details Custom info for finding terms.
     * @param {import('settings').ProfileOptions} options The options.
     * @returns {import('translation').FindTermsOptions} An options object.
     */
    _getTranslatorFindTermsOptions(mode, details, options) {
        let {matchType, deinflect, primaryReading} = details;
        if (typeof matchType !== 'string') { matchType = /** @type {import('translation').FindTermsMatchType} */ ('exact'); }
        if (typeof deinflect !== 'boolean') { deinflect = true; }
        if (typeof primaryReading !== 'string') { primaryReading = ''; }
        let {enabledDictionaryMap, textReplacements} = this._getTranslatorPreparedProfileOptions(options);
        const {
            general: {mainDictionary, sortFrequencyDictionary, sortFrequencyDictionaryOrder, language},
            scanning: {alphanumeric},
            translation: {searchResolution},
        } = options;
        let excludeDictionaryDefinitions = null;
        if (mode === 'merge' && !enabledDictionaryMap.has(mainDictionary)) {
            enabledDictionaryMap = new Map(enabledDictionaryMap);
            enabledDictionaryMap.set(mainDictionary, {
                index: enabledDictionaryMap.size,
                alias: mainDictionary,
                allowSecondarySearches: false,
                partsOfSpeechFilter: true,
                useDeinflections: true,
            });
            excludeDictionaryDefinitions = new Set();
            excludeDictionaryDefinitions.add(mainDictionary);
        }
        return {
            matchType,
            deinflect,
            primaryReading,
            mainDictionary,
            sortFrequencyDictionary,
            sortFrequencyDictionaryOrder,
            removeNonJapaneseCharacters: !alphanumeric,
            searchResolution,
            textReplacements,
            enabledDictionaryMap,
            excludeDictionaryDefinitions,
            language,
            useAllFrequencyDictionaries: false,
        };
    }

    /**
     * Creates an options object for use with `Translator.findKanji`.
     * @param {import('settings').ProfileOptions} options The options.
     * @returns {import('translation').FindKanjiOptions} An options object.
     */
    _getTranslatorFindKanjiOptions(options) {
        const {enabledDictionaryMap} = this._getTranslatorPreparedProfileOptions(options);
        return {
            enabledDictionaryMap,
            removeNonJapaneseCharacters: !options.scanning.alphanumeric,
        };
    }

    /**
     * @param {import('settings').ProfileOptions} options
     * @returns {{enabledDictionaryMap: Map<string, import('translation').FindTermDictionary>, textReplacements: (?(import('translation').FindTermsTextReplacement[]))[]}}
     */
    _getTranslatorPreparedProfileOptions(options) {
        const cached = this._translatorProfileOptionsCache.get(options);
        if (typeof cached !== 'undefined') { return cached; }
        const value = {
            enabledDictionaryMap: this._getTranslatorEnabledDictionaryMap(options),
            textReplacements: this._getTranslatorTextReplacements(options.translation.textReplacements),
        };
        this._translatorProfileOptionsCache.set(options, value);
        return value;
    }

    /**
     * @param {import('settings').ProfileOptions} options
     * @returns {Map<string, import('translation').FindTermDictionary>}
     */
    _getTranslatorEnabledDictionaryMap(options) {
        const enabledDictionaryMap = new Map();
        for (const dictionary of options.dictionaries) {
            if (!dictionary.enabled) { continue; }
            const {name, alias, allowSecondarySearches, partsOfSpeechFilter, useDeinflections} = dictionary;
            enabledDictionaryMap.set(name, {
                index: enabledDictionaryMap.size,
                alias,
                allowSecondarySearches,
                partsOfSpeechFilter,
                useDeinflections,
            });
        }
        return enabledDictionaryMap;
    }

    /**
     * @param {import('settings').TranslationTextReplacementOptions} textReplacementsOptions
     * @returns {(?(import('translation').FindTermsTextReplacement[]))[]}
     */
    _getTranslatorTextReplacements(textReplacementsOptions) {
        /** @type {(?(import('translation').FindTermsTextReplacement[]))[]} */
        const textReplacements = [];
        for (const group of textReplacementsOptions.groups) {
            /** @type {import('translation').FindTermsTextReplacement[]} */
            const textReplacementsEntries = [];
            for (const {pattern, ignoreCase, replacement} of group) {
                let patternRegExp;
                try {
                    patternRegExp = ignoreCase ?
                        new RegExp(pattern.replace(/['’]/g, "['’]"), 'gi') :
                        new RegExp(pattern, 'g');
                } catch (e) {
                    // Invalid pattern
                    continue;
                }
                textReplacementsEntries.push({pattern: patternRegExp, replacement});
            }
            if (textReplacementsEntries.length > 0) {
                textReplacements.push(textReplacementsEntries);
            }
        }
        if (textReplacements.length === 0 || textReplacementsOptions.searchOriginal) {
            textReplacements.unshift(null);
        }
        return textReplacements;
    }

    /**
     * @returns {Promise<void>}
     */
    async _openWelcomeGuidePageOnce() {
        const result = await chrome.storage.session.get(['openedWelcomePage']);
        if (!result.openedWelcomePage) {
            await Promise.all([
                this._openWelcomeGuidePage(),
                chrome.storage.session.set({openedWelcomePage: true}),
            ]);
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async _openWelcomeGuidePage() {
        await this._createTab(chrome.runtime.getURL('/welcome.html'));
    }

    /**
     * @returns {Promise<void>}
     */
    async _openInfoPage() {
        await this._createTab(chrome.runtime.getURL('/info.html'));
    }

    /**
     * @param {import('backend').Mode} mode
     */
    async _openSettingsPage(mode) {
        const manifest = chrome.runtime.getManifest();
        const optionsUI = manifest.options_ui;
        if (typeof optionsUI === 'undefined') { throw new Error('Failed to find options_ui'); }
        const {page} = optionsUI;
        if (typeof page === 'undefined') { throw new Error('Failed to find options_ui.page'); }
        const url = chrome.runtime.getURL(page);
        switch (mode) {
            case 'existingOrNewTab':
                await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
                    chrome.runtime.openOptionsPage(() => {
                        const e = chrome.runtime.lastError;
                        if (e) {
                            reject(new Error(e.message));
                        } else {
                            resolve();
                        }
                    });
                }));
                break;
            case 'newTab':
                await this._createTab(url);
                break;
        }
    }

    /**
     * @param {string} url
     * @returns {Promise<chrome.tabs.Tab>}
     */
    _createTab(url) {
        return new Promise((resolve, reject) => {
            chrome.tabs.create({url}, (tab) => {
                const e = chrome.runtime.lastError;
                if (e) {
                    reject(new Error(e.message));
                } else {
                    resolve(tab);
                }
            });
        });
    }

    /**
     * @param {string} url
     * @returns {Promise<chrome.tabs.Tab>}
     */
    _updateTab(url) {
        return new Promise((resolve, reject) => {
            chrome.tabs.update({url}, (tab) => {
                const e = chrome.runtime.lastError;
                if (e || !tab) {
                    reject(new Error(e ? e.message : 'No active tab to update.'));
                } else {
                    resolve(tab);
                }
            });
        });
    }

    /**
     * @param {number} tabId
     * @returns {Promise<chrome.tabs.Tab>}
     */
    _getTabById(tabId) {
        return new Promise((resolve, reject) => {
            chrome.tabs.get(
                tabId,
                (result) => {
                    const e = chrome.runtime.lastError;
                    if (e) {
                        reject(new Error(e.message));
                    } else {
                        resolve(result);
                    }
                },
            );
        });
    }

    /**
     * @returns {Promise<void>}
     */
    async _checkPermissions() {
        this._permissions = await getAllPermissions();
        this._updateBadge();
    }

    /**
     * @returns {boolean}
     */
    _canObservePermissionsChanges() {
        return isObjectNotArray(chrome.permissions) && isObjectNotArray(chrome.permissions.onAdded) && isObjectNotArray(chrome.permissions.onRemoved);
    }

    /**
     * @param {import('settings').ProfileOptions} options
     * @returns {boolean}
     */
    _hasRequiredPermissionsForSettings(options) {
        if (!this._canObservePermissionsChanges()) { return true; }
        return this._permissions === null || hasRequiredPermissionsForOptions(this._permissions, options);
    }

    /**
     * Only request this permission for Firefox versions >= 77.
     * https://bugzilla.mozilla.org/show_bug.cgi?id=1630413
     * @returns {Promise<void>}
     */
    async _requestPersistentStorage() {
        try {
            if (await navigator.storage.persisted()) { return; }

            const {vendor, version} = await browser.runtime.getBrowserInfo();
            if (vendor !== 'Mozilla') { return; }

            const match = /^\d+/.exec(version);
            if (match === null) { return; }

            const versionNumber = Number.parseInt(match[0], 10);
            if (!(Number.isFinite(versionNumber) && versionNumber >= 77)) { return; }

            await navigator.storage.persist();
        } catch (e) {
            // NOP
        }
    }

    /**
     * @param {{path: string, dictionary: string}[]} targets
     * @returns {Promise<import('dictionary-database').MediaDataStringContent[]>}
     */
    async _getNormalizedDictionaryDatabaseMedia(targets) {
        await this._awaitDictionaryMutationSettled();
        await this._awaitDictionaryRefreshSettled();
        await this._ensureDictionaryDatabaseReady();
        const results = [];
        for (const item of await this._dictionaryDatabase.getMedia(targets)) {
            const {content, dictionary, height, mediaType, path, width} = item;
            const content2 = arrayBufferToBase64(content);
            results.push({content: content2, dictionary, height, mediaType, path, width});
        }
        return results;
    }

    /**
     * @returns {Promise<void>}
     */
    async _ensureDictionaryDatabaseReady() {
        const isPreparedMethod = /** @type {unknown} */ (Reflect.get(this._dictionaryDatabase, 'isPrepared'));
        if (typeof isPreparedMethod === 'function') {
            const isPrepared = /** @type {() => boolean} */ (isPreparedMethod).call(this._dictionaryDatabase);
            if (isPrepared) {
                return;
            }
        }
        if (this._dictionaryDatabasePreparePromise !== null) {
            await this._dictionaryDatabasePreparePromise;
            return;
        }
        this._dictionaryDatabasePreparePromise = (async () => {
            await this._dictionaryDatabase.prepare();
            await Promise.resolve(this._translator.clearDatabaseCaches());
        })();
        try {
            await this._dictionaryDatabasePreparePromise;
        } finally {
            this._dictionaryDatabasePreparePromise = null;
        }
    }

    /**
     * @param {string} text
     * @param {string[]} dictionaryNames
     * @returns {Promise<unknown>}
     */
    async _debugDictionaryLookupStateLocal(text, dictionaryNames) {
        const database = this._dictionaryDatabase;
        const findDirectTermIdsValue = /** @type {unknown} */ (Reflect.get(database, '_findDirectTermIds'));
        const fetchTermRowsByIdsValue = /** @type {unknown} */ (Reflect.get(database, '_fetchTermRowsByIds'));
        const ensureRecordDictionariesLoadedValue = /** @type {unknown} */ (Reflect.get(database, '_ensureDirectTermIndexesLoaded'));
        if (typeof findDirectTermIdsValue !== 'function' || typeof fetchTermRowsByIdsValue !== 'function') {
            return {
                ok: false,
                reason: 'debug lookup unavailable',
                text,
                dictionaryNames,
            };
        }
        // These hooks are present only on the local database, not its worker
        // proxy. Check availability before applying their source contracts.
        const findDirectTermIds = /** @type {(dictionary: string, query: string, field: 'expression'|'reading') => number[]} */ (findDirectTermIdsValue);
        const fetchTermRowsByIds = /** @type {(ids: Iterable<number>) => Promise<Map<number, import('dictionary-database').DatabaseTermEntryWithId>>} */ (fetchTermRowsByIdsValue);
        if (typeof ensureRecordDictionariesLoadedValue === 'function') {
            const ensureRecordDictionariesLoaded = /** @type {(names: Iterable<string>) => Promise<void>} */ (ensureRecordDictionariesLoadedValue);
            await ensureRecordDictionariesLoaded.call(database, dictionaryNames);
        }
        /** @type {Map<number, {dictionary: string, matchSource: string}>} */
        const ids = new Map();
        /** @type {Array<Record<string, unknown>>} */
        const directHits = [];
        const recordStoreValue = /** @type {unknown} */ (Reflect.get(database, '_termRecordStore'));
        const contentStoreValue = /** @type {unknown} */ (Reflect.get(database, '_termContentStore'));
        const termRecordStore = /** @type {Partial<import('../dictionary/term-record-opfs-store.js').TermRecordOpfsStore>|null} */ (
            typeof recordStoreValue === 'object' && recordStoreValue !== null ? recordStoreValue : null
        );
        const termContentStore = /** @type {Partial<import('../dictionary/term-content-opfs-store.js').TermContentOpfsStore>|null} */ (
            typeof contentStoreValue === 'object' && contentStoreValue !== null ? contentStoreValue : null
        );
        const getRecordById = termRecordStore?.getById?.bind(termRecordStore);
        const readSlice = termContentStore?.readSlice;
        const getLastReadErrorDetails = termContentStore?.getLastReadErrorDetails;
        const getDebugState = termContentStore?.getDebugState;
        const textDecoder = new TextDecoder();
        for (const dictionaryNameRaw of dictionaryNames) {
            const dictionaryName = String(dictionaryNameRaw || '');
            if (dictionaryName.length === 0) { continue; }
            const expressionIds = /** @type {number[]} */ (
                findDirectTermIds.call(database, dictionaryName, text, 'expression')
            );
            const readingIds = /** @type {number[]} */ (
                findDirectTermIds.call(database, dictionaryName, text, 'reading')
            );
            for (const id of expressionIds) {
                if (typeof id === 'number' && id > 0 && !ids.has(id)) {
                    ids.set(id, {dictionary: dictionaryName, matchSource: 'expression'});
                }
            }
            for (const id of readingIds) {
                if (typeof id === 'number' && id > 0 && !ids.has(id)) {
                    ids.set(id, {dictionary: dictionaryName, matchSource: 'reading'});
                }
            }
            directHits.push({
                dictionary: dictionaryName,
                expressionHitCount: expressionIds.length,
                readingHitCount: readingIds.length,
                firstExpressionIds: expressionIds.slice(0, 5),
                firstReadingIds: readingIds.slice(0, 5),
            });
        }
        const rowsById = await fetchTermRowsByIds.call(database, ids.keys());
        const rows = [];
        for (const [id, match] of ids) {
            const row = rowsById.get(id);
            const rawRecord = typeof getRecordById === 'function' ? getRecordById(id) : null;
            let rawContentPreview = null;
            let readErrorDetails = null;
            if (
                rawRecord &&
                typeof rawRecord.entryContentOffset === 'number' &&
                rawRecord.entryContentOffset >= 0 &&
                typeof rawRecord.entryContentLength === 'number' &&
                rawRecord.entryContentLength > 0 &&
                typeof readSlice === 'function'
            ) {
                try {
                    const bytes = await readSlice.call(
                        termContentStore,
                        rawRecord.entryContentOffset,
                        Math.min(rawRecord.entryContentLength, 120),
                    );
                    if (!(bytes instanceof Uint8Array)) {
                        rawContentPreview = '<read-null>';
                        readErrorDetails = typeof getLastReadErrorDetails === 'function' ?
                            getLastReadErrorDetails.call(termContentStore) :
                            null;
                    } else {
                        rawContentPreview = textDecoder.decode(bytes).replaceAll(/\s+/g, ' ').slice(0, 120);
                    }
                } catch (_) {
                    rawContentPreview = '<read-failed>';
                    readErrorDetails = typeof getLastReadErrorDetails === 'function' ?
                        getLastReadErrorDetails.call(termContentStore) :
                        null;
                }
            }
            rows.push({
                id,
                dictionary: row?.dictionary ?? match.dictionary,
                matchSource: match.matchSource,
                expression: row?.expression ?? '',
                reading: row?.reading ?? '',
                glossaryLength: Array.isArray(row?.glossary) ? row.glossary.length : null,
                rawEntryContentOffset: rawRecord?.entryContentOffset ?? null,
                rawEntryContentLength: rawRecord?.entryContentLength ?? null,
                rawEntryContentDictName: rawRecord?.entryContentDictName ?? null,
                rawContentPreview,
                readErrorDetails,
            });
            if (rows.length >= 10) { break; }
        }
        return {
            ok: true,
            text,
            dictionaryNames,
            directHits,
            rowSample: rows,
            termContentStoreDebugState: typeof getDebugState === 'function' ? getDebugState.call(termContentStore) : null,
        };
    }

    /**
     * @param {boolean} active
     * @param {string|undefined} [ownerId]
     * @param {boolean} [frontendPending]
     * @param {{type: import('backend').DatabaseUpdateType, cause: import('backend').DatabaseUpdateCause}|undefined} [databaseUpdated]
     * @returns {Promise<void>}
     */
    async _setDictionaryImportMode(active, ownerId, frontendPending = false, databaseUpdated = void 0) {
        if (
            this._setDictionaryImportModePromise === null &&
            !active &&
            typeof databaseUpdated === 'undefined' &&
            typeof ownerId === 'string' &&
            !frontendPending &&
            /^[a-zA-Z0-9:_-]{1,128}$/.test(ownerId) &&
            this._dictionaryImportOwners?.has(ownerId) !== true &&
            (this._dictionaryImportOwners?.size ?? 0) === 0 &&
            !this._deferredDictionaryRefreshDuringImport &&
            (this._pendingDatabaseUpdatedNotifications?.length ?? 0) === 0 &&
            this._dictionaryImportOwnerPublications?.has(ownerId) !== true
        ) {
            this._setTermContentOptimizationHold(ownerId, false);
            return;
        }
        while (this._setDictionaryImportModePromise !== null) {
            try {
                await this._setDictionaryImportModePromise;
            } catch (_) {
                // A later transition must still run so it can recover the requested state.
            }
        }
        const transitionPromise = (async () => {
            this._dictionaryImportOwners ??= new Set();
            this._ownedDictionaryImports ??= new Map();
            this._pendingOptimizationHoldReleases ??= new Set();
            if (
                !active &&
                databaseUpdated &&
                typeof databaseUpdated.type === 'string' &&
                typeof databaseUpdated.cause === 'string'
            ) {
                this._clearTextParseCache();
                if (databaseUpdated.type === 'dictionary' && databaseUpdated.cause !== 'import') {
                    this._dictionaryCacheInvalidationGeneration = (this._dictionaryCacheInvalidationGeneration ?? 0) + 1;
                }
                if (databaseUpdated.type === 'dictionary') {
                    this._deferredDictionaryRefreshDuringImport = true;
                }
                this._queueDeferredDatabaseUpdatedNotification(databaseUpdated.type, databaseUpdated.cause);
            }
            const maintenanceHoldId = ownerId ?? 'anonymous-import-mode';
            const releaseCompletedOptimizationHolds = () => {
                if (!frontendPending) {
                    this._pendingOptimizationHoldReleases.delete(maintenanceHoldId);
                    this._setTermContentOptimizationHold(maintenanceHoldId, false);
                }
                if (this._pendingOptimizationHoldReleases.size > 0) {
                    const pendingReleases = [...this._pendingOptimizationHoldReleases];
                    this._pendingOptimizationHoldReleases.clear();
                    for (const holdId of pendingReleases) {
                        if (!this._dictionaryImportOwners.has(holdId)) {
                            this._setTermContentOptimizationHold(holdId, false);
                        }
                    }
                }
            };
            if (typeof ownerId !== 'undefined') {
                if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(ownerId)) { throw new Error('Invalid dictionary import session owner'); }
                if (active) {
                    if (!this._dictionaryImportOwners.has(ownerId) && this._dictionaryImportOwners.size >= 128) { throw new Error('Dictionary import session owner registry is full'); }
                    this._dictionaryImportOwners.add(ownerId);
                } else {
                    if (!this._dictionaryImportOwners.delete(ownerId)) {
                        // A second completion or a lost release ACK must still
                        // reconcile the desired hold state after UI publication.
                        if (frontendPending) { return; }
                        if (this._dictionaryImportOwners.size > 0 || (!this._deferredDictionaryRefreshDuringImport && this._pendingDatabaseUpdatedNotifications.length === 0)) {
                            this._setTermContentOptimizationHold(maintenanceHoldId, false);
                            return;
                        }
                    }
                    if (this._dictionaryImportOwnerPublications?.delete(ownerId)) {
                        // A page can disappear after publication but before its
                        // settings-side notification. The backend retains that
                        // obligation until the whole session releases ownership.
                        this._deferredDictionaryRefreshDuringImport = true;
                        this._queueDeferredDatabaseUpdatedNotification('dictionary', 'import');
                    }
                    const ownedOperations = [...this._ownedDictionaryImports].filter(([, operation]) => operation.ownerId === ownerId);
                    for (const [, operation] of ownedOperations) {
                        operation.cancelled = true;
                        operation.downloadAbortController?.abort();
                        if (operation.responseDetachObserver) {
                            operation.responseDetachObserver();
                        } else {
                            operation.responseCleanup?.();
                        }
                    }
                    for (const [operationId, operation] of ownedOperations) {
                        try {
                            if (this._offscreen !== null) {
                                await this._offscreen.sendMessagePromise({action: 'cancelDictionaryImportOffscreen', params: {operationId}});
                            } else if (this._localDictionaryRuntime !== null) {
                                await this._localDictionaryRuntime.sendMessagePromise({action: 'cancelDictionaryImportOffscreen', params: {operationId}});
                            }
                        } catch (error) {
                            reportDiagnostics('dictionary-import-cancel-failed', {operationId, error: toError(error).message});
                        }
                        this._retireOwnedDictionaryImport(operationId, operation);
                    }
                    if (this._dictionaryImportOwners.size > 0) {
                        if (!frontendPending) { this._setTermContentOptimizationHold(maintenanceHoldId, false); }
                        return;
                    }
                }
            } else if (!active && this._dictionaryImportOwners.size > 0) {
                return;
            }
            if (active) {
                // Remember desired ownership even if transport applied the hold
                // but lost its ACK. Ordinary requests replay this same snapshot.
                this._pendingOptimizationHoldReleases.delete(maintenanceHoldId);
                this._setTermContentOptimizationHold(maintenanceHoldId, true);
            }
            const hasDeferredRefresh = (
                this._deferredDictionaryRefreshDuringImport ||
                this._pendingDatabaseUpdatedNotifications.length > 0
            );
            if (this._dictionaryImportModeActive === active && !(active === false && hasDeferredRefresh)) {
                if (!active) { releaseCompletedOptimizationHolds(); }
                return;
            }
            this._clearTextParseCache();
            if (active) {
                this._dictionaryImportModeActive = true;
                if (this._dictionaryDatabasePreparePromise !== null) {
                    try {
                        await this._dictionaryDatabasePreparePromise;
                    } catch (_) {
                        // NOP
                    }
                }
                await Promise.resolve(this._translator.clearDatabaseCaches());
                reportDiagnostics('dictionary-import-mode-changed', {active: true});
                return;
            }

            this._dictionaryImportModeActive = false;
            this._dictionaryImportPublishedSummaries?.clear();
            const hadDeferredRefresh = this._deferredDictionaryRefreshDuringImport || this._pendingDatabaseUpdatedNotifications.length > 0;
            let notificationGeneration = 0;
            const queuedNotifications = this._pendingDatabaseUpdatedNotifications;
            const canReuseActiveImportConnection = (
                queuedNotifications.length > 0 &&
                queuedNotifications.every(({type, cause}) => type === 'dictionary' && cause === 'import')
            );
            const adoptCurrentConnectionMethod = (
                this._dictionaryDatabase && typeof this._dictionaryDatabase === 'object' ?
                /** @type {unknown} */ (Reflect.get(this._dictionaryDatabase, 'adoptCurrentConnectionAfterImport')) :
                void 0
            );
            const canAdoptOnImportModeExit = (
                canReuseActiveImportConnection &&
                this._dictionaryDatabase instanceof DictionaryDatabaseProxy &&
                this._dictionaryDatabase.isPrepared() &&
                typeof adoptCurrentConnectionMethod === 'function'
            );
            try {
                // Reopening is part of refresh recovery too. A transient open
                // failure must retain and retry the publication notification.
                // When exiting import mode with import-only notifications and a
                // database handle that can adopt the live import connection,
                // skip the redundant pre-adoption prepare IPC round-trips.
                if (!canAdoptOnImportModeExit) {
                    await this._ensureDictionaryDatabaseReady();
                }
                reportDiagnostics('dictionary-import-mode-changed', {active: false});
                this._deferredDictionaryRefreshDuringImport = false;
                reportDiagnostics('dictionary-refresh-on-import-mode-exit', {hadDeferredRefresh});
                notificationGeneration = this._databaseUpdatedNotificationGeneration ?? 0;
                if ((this._dictionaryCacheInvalidationGeneration ?? 0) > (this._dictionaryCacheInvalidationCompletedGeneration ?? 0)) {
                    await this._flushDictionaryCacheInvalidation();
                }
                const canReuseActiveImportConnectionForRefresh = (
                    (this._databaseUpdatedNotificationGeneration ?? 0) === notificationGeneration &&
                    this._pendingDatabaseUpdatedNotifications.length > 0 &&
                    this._pendingDatabaseUpdatedNotifications.every(({type, cause}) => type === 'dictionary' && cause === 'import')
                );
                await this._refreshDictionaryDatabaseAfterUpdate({
                    reuseActiveImportConnection: canReuseActiveImportConnectionForRefresh,
                });
            } catch (error) {
                // Keep the hold through recovery; optional transport cannot make
                // an otherwise completed import fail or release it prematurely.
                if (!frontendPending) { this._pendingOptimizationHoldReleases.add(maintenanceHoldId); }
                this._deferredDictionaryRefreshDuringImport = true;
                reportDiagnostics('dictionary-refresh-on-import-mode-exit-failed', {
                    hadDeferredRefresh,
                    pendingNotificationCount: this._pendingDatabaseUpdatedNotifications.length,
                    error: `${error}`,
                });
                this._scheduleDictionaryRefreshRetry('import-mode-exit-refresh-failed');
                throw error;
            }
            if ((this._databaseUpdatedNotificationGeneration ?? 0) !== notificationGeneration) {
                // This refresh started before a newer update failed to refresh.
                // Keep its notification and retry; an older success cannot clear
                // a newer generation's recovery obligation.
                if (!frontendPending) { this._pendingOptimizationHoldReleases.add(maintenanceHoldId); }
                this._deferredDictionaryRefreshDuringImport = true;
                this._scheduleDictionaryRefreshRetry('database-update-arrived-during-refresh');
                return;
            }
            const pendingNotifications = this._pendingDatabaseUpdatedNotifications.splice(0, this._pendingDatabaseUpdatedNotifications.length);
            for (const {type, cause} of pendingNotifications) {
                this._sendApplicationDatabaseUpdated(type, cause);
            }
            this._clearDictionaryRefreshRetry();
            releaseCompletedOptimizationHolds();
        })();
        this._setDictionaryImportModePromise = transitionPromise;
        try {
            await transitionPromise;
        } finally {
            if (this._setDictionaryImportModePromise === transitionPromise) {
                this._setDictionaryImportModePromise = null;
            }
        }
    }

    /**
     * @param {string} ownerId
     * @param {boolean} active
     * @throws {TypeError} If synchronizing the desired runtime state fails.
     */
    _setTermContentOptimizationHold(ownerId, active) {
        this._termContentOptimizationHolds ??= new Set();
        if (active) {
            this._termContentOptimizationHolds.add(ownerId);
        } else {
            this._termContentOptimizationHolds.delete(ownerId);
        }
        this._syncTermContentOptimizationState();
    }

    /** Store the desired snapshot synchronously. Sending it alone is best effort. */
    _syncTermContentOptimizationState() {
        this._termContentOptimizationSessionId ??= crypto.randomUUID();
        this._termContentOptimizationRevision = (this._termContentOptimizationRevision ?? 0) + 1;
        const state = {
            sessionId: this._termContentOptimizationSessionId,
            revision: this._termContentOptimizationRevision,
            ready: this._termContentOptimizationReady === true,
            // The scheduler only needs to know whether any owner remains. Bound
            // the snapshot even when orphaned holds survive many closed pages.
            ownerIds: [...this._termContentOptimizationHolds ?? []].slice(0, 128),
        };
        (this._offscreen ?? this._localDictionaryRuntime)?.setTermContentOptimizationState?.(state);
    }

    /**
     * @param {unknown} mode
     * @param {import('backend').Mode} defaultValue
     * @returns {import('backend').Mode}
     */
    _normalizeOpenSettingsPageMode(mode, defaultValue) {
        switch (mode) {
            case 'existingOrNewTab':
            case 'existingOrCurrentTab':
            case 'newTab':
            case 'popup':
                return mode;
            default:
                return defaultValue;
        }
    }

    /**
     * @param {number} tabId
     * @param {number} frameId
     * @param {() => void} handler
     */
    _addApplicationReadyHandler(tabId, frameId, handler) {
        const key = `${tabId}:${frameId}`;
        let handlers = this._applicationReadyHandlers.get(key);
        if (typeof handlers === 'undefined') {
            handlers = [];
            this._applicationReadyHandlers.set(key, handlers);
        }
        handlers.push(handler);
    }

    /**
     * @param {number} tabId
     * @param {number} frameId
     * @param {() => void} handler
     * @returns {boolean}
     */
    _removeApplicationReadyHandler(tabId, frameId, handler) {
        const key = `${tabId}:${frameId}`;
        const handlers = this._applicationReadyHandlers.get(key);
        if (typeof handlers === 'undefined') { return false; }
        const index = handlers.indexOf(handler);
        if (index < 0) { return false; }
        handlers.splice(index, 1);
        if (handlers.length === 0) {
            this._applicationReadyHandlers.delete(key);
        }
        return true;
    }
}
