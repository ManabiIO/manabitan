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

import {API} from '../comm/api.js';
import {ClipboardReader} from '../comm/clipboard-reader.js';
import {createApiMap, invokeApiMapHandler} from '../core/api-map.js';
import {ExtensionError} from '../core/extension-error.js';
import {log} from '../core/log.js';
import {reportDiagnostics} from '../core/diagnostics-reporter.js';
import {sanitizeCSS} from '../core/utilities.js';
import {getSqlite3} from '../dictionary/sqlite-wasm.js';
import {WebExtension} from '../extension/web-extension.js';
import {TermContentOptimizationControl} from './term-content-optimization-control.js';
import {DictionaryWorkerClient} from './dictionary-worker-client.js';
import {createImportResponsePortRelay} from './import-response-port-relay.js';

const structuredLookupAcceptanceDelayMs = 250;

/**
 * This class controls the core logic of the extension, including API calls
 * and various forms of communication between browser tabs and external applications.
 */
export class Offscreen {
    /**
     * Creates a new instance.
     */
    constructor() {
        /** @type {ClipboardReader} */
        this._clipboardReader = new ClipboardReader(
            (typeof document === 'object' && document !== null ? document : null),
            '#clipboard-paste-target',
            '#clipboard-rich-content-paste-target',
        );

        /* eslint-disable @stylistic/no-multi-spaces */
        /** @type {import('offscreen').ApiMap} */
        this._apiMap = createApiMap([
            ['clipboardGetTextOffscreen',      this._getTextHandler.bind(this)],
            ['clipboardGetImageOffscreen',     this._getImageHandler.bind(this)],
            ['clipboardSetBrowserOffscreen',   this._setClipboardBrowser.bind(this)],
            ['databasePrepareOffscreen',       this._prepareDatabaseHandler.bind(this)],
            ['setTermContentOptimizationHoldOffscreen', this._setTermContentOptimizationHoldHandler.bind(this)],
            ['databaseRefreshOffscreen',       this._refreshDatabaseHandler.bind(this)],
            ['getDatabaseRuntimeStateOffscreen', this._getDatabaseRuntimeStateHandler.bind(this)],
            ['databaseSetSuspendedOffscreen',  this._setDatabaseSuspendedHandler.bind(this)],
            ['getDictionaryInfoOffscreen',     this._getDictionaryInfoHandler.bind(this)],
            ['getDictionaryMaintenanceStatusOffscreen', this._getDictionaryMaintenanceStatusHandler.bind(this)],
            ['deleteDictionaryOffscreen',      this._deleteDictionaryHandler.bind(this)],
            ['replaceDictionaryTitleOffscreen', this._replaceDictionaryTitleHandler.bind(this)],
            ['getDictionaryCountsOffscreen',   this._getDictionaryCountsHandler.bind(this)],
            ['getDictionaryTermProbeOffscreen', this._getDictionaryTermProbeHandler.bind(this)],
            ['findTermsBulkOffscreen',         this._findTermsBulkHandler.bind(this)],
            ['warmTermLookupCachesOffscreen',  this._warmTermLookupCachesHandler.bind(this)],
            ['debugDictionaryStorageStateOffscreen', this._debugDictionaryStorageStateHandler.bind(this)],
            ['debugDictionaryLookupStateOffscreen', this._debugDictionaryLookupStateHandler.bind(this)],
            ['databasePurgeOffscreen',         this._purgeDatabaseHandler.bind(this)],
            ['databaseGetMediaOffscreen',      this._getMediaHandler.bind(this)],
            ['findKanjiOffscreen',             this._findKanjiHandler.bind(this)],
            ['findTermsOffscreen',             this._findTermsHandler.bind(this)],
            ['getTermFrequenciesOffscreen',    this._getTermFrequenciesHandler.bind(this)],
            ['clearDatabaseCachesOffscreen',   this._clearDatabaseCachesHandler.bind(this)],
            ['cancelDictionaryImportOffscreen', this._cancelDictionaryImportHandler.bind(this)],
            ['createAndRegisterPortOffscreen', () => this._createAndRegisterPort(false)],
            ['sanitizeCSSOffscreen',           this._sanitizeCSSOffscreen.bind(this)],
        ]);
        /* eslint-enable @stylistic/no-multi-spaces */

        /** @type {import('offscreen').McApiMap} */
        this._mcApiMap = createApiMap([
            ['connectToDatabaseWorker', this._connectToDatabaseWorkerHandler.bind(this)],
            ['connectDirectLookupPort', this._connectDirectLookupPortHandler.bind(this)],
            ['importDictionaryOffscreen', this._importDictionaryOffscreenHandler.bind(this)],
            ['findTermsStructuredOffscreen', this._findTermsStructuredHandler.bind(this)],
        ]);

        /** @type {?Promise<void>} */
        this._prepareDatabasePromise = null;
        /** @type {TermContentOptimizationControl} */
        this._termContentOptimizationControl = new TermContentOptimizationControl();
        /** @type {?MessagePort} */
        this._currentControlPort = null;
        /** @type {?Promise<void>} */
        this._registerPortPromise = null;
        /** @type {boolean} */
        this._registerPortPending = false;
        /** @type {DictionaryWorkerClient} */
        this._dictionaryWorkerClient = new DictionaryWorkerClient(
            // Persistence uses the SAH-pool VFS without SQLite's async OPFS proxy.
            '/js/background/offscreen-dictionary-worker.js?opfs-disable',
            {
                context: 'Offscreen dictionary worker',
                onFatalError: (error) => {
                    log.error(error);
                    try {
                        this._currentControlPort?.postMessage({directLookupClosed: true});
                    } catch (_) {
                        // Control port may already be closed.
                    }
                },
            },
        );

        /**
         * @type {API}
         */
        this._api = new API(new WebExtension());
    }

    /** */
    prepare() {
        chrome.runtime.onMessage.addListener(this._onMessage.bind(this));
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            void this._createAndRegisterPort(true).catch((error) => {
                this._reportControlPortRegistrationFailure(error, 'controllerchange');
            });
        });
        void this._createAndRegisterPort(false).catch((error) => {
            this._reportControlPortRegistrationFailure(error, 'prepare');
        });
        void this._reportOpfsPreflight();
    }

    /**
     * @param {unknown} error
     * @param {string} stage
     * @returns {void}
     */
    _reportControlPortRegistrationFailure(error, stage) {
        const normalizedError = error instanceof Error ? error : new Error(String(error));
        reportDiagnostics('offscreen-control-port-registration-failed', {
            stage,
            message: normalizedError.message,
        });
        log.error(normalizedError);
    }

    /**
     * @returns {Promise<void>}
     */
    async _reportOpfsPreflight() {
        const locationValue = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (Reflect.get(globalThis, 'location') ?? {}));
        const navigatorValue = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (Reflect.get(globalThis, 'navigator') ?? {}));
        const storageValue = /** @type {Record<string, unknown>} */ (Reflect.get(navigatorValue, 'storage') ?? {});
        /** @type {Record<string, unknown>} */
        const payload = {
            context: {
                href: typeof locationValue.href === 'string' ? locationValue.href : null,
                origin: typeof locationValue.origin === 'string' ? locationValue.origin : null,
                hasNavigatorStorage: typeof storageValue === 'object' && storageValue !== null,
                hasStorageGetDirectory: typeof storageValue.getDirectory === 'function',
                hasFileSystemHandle: typeof Reflect.get(globalThis, 'FileSystemHandle') === 'function',
                hasFileSystemDirectoryHandle: typeof Reflect.get(globalThis, 'FileSystemDirectoryHandle') === 'function',
                hasFileSystemFileHandle: typeof Reflect.get(globalThis, 'FileSystemFileHandle') === 'function',
                hasCreateSyncAccessHandle: (
                    typeof Reflect.get(globalThis, 'FileSystemFileHandle') === 'function' &&
                    typeof Reflect.get(
                        /** @type {{prototype?: Record<string, unknown>}} */ (/** @type {unknown} */ (Reflect.get(globalThis, 'FileSystemFileHandle'))).prototype ?? {},
                        'createSyncAccessHandle',
                    ) === 'function'
                ),
                userAgent: typeof navigatorValue.userAgent === 'string' ? navigatorValue.userAgent : null,
            },
        };
        try {
            const sqlite3 = await getSqlite3();
            /**
             * @param {unknown} pointer
             * @returns {string|number|null}
             */
            const serializePointer = (pointer) => {
                if (typeof pointer === 'bigint') {
                    return pointer.toString();
                }
                if (typeof pointer === 'number') {
                    return pointer;
                }
                return null;
            };
            /**
             * @param {unknown} pointer
             * @returns {boolean}
             */
            const isNonZeroPointer = (pointer) => {
                if (typeof pointer === 'bigint') {
                    return pointer !== 0n;
                }
                if (typeof pointer === 'number') {
                    return pointer !== 0;
                }
                return false;
            };
            const findVfs = sqlite3?.capi?.sqlite3_vfs_find;
            const opfsSahpoolVfsRaw = typeof findVfs === 'function' ? findVfs('opfs-sahpool') : null;
            payload.sqlite = {
                sqliteVersion: sqlite3?.version?.libVersion ?? null,
                hasInstallOpfsSAHPoolVfs: typeof Reflect.get(sqlite3, 'installOpfsSAHPoolVfs') === 'function',
                hasOpfsSahpoolVfs: opfsSahpoolVfsRaw !== null && isNonZeroPointer(opfsSahpoolVfsRaw),
                opfsSahpoolVfsPtr: serializePointer(opfsSahpoolVfsRaw),
            };
        } catch (e) {
            payload.sqliteInitError = (e instanceof Error) ? e.message : String(e);
        }
        reportDiagnostics('offscreen-opfs-preflight', payload);
    }

    /** @type {import('offscreen').ApiHandler<'clipboardGetTextOffscreen'>} */
    async _getTextHandler({useRichText}) {
        return await this._clipboardReader.getText(useRichText);
    }

    /** @type {import('offscreen').ApiHandler<'clipboardGetImageOffscreen'>} */
    async _getImageHandler() {
        return await this._clipboardReader.getImage();
    }

    /** @type {import('offscreen').ApiHandler<'clipboardSetBrowserOffscreen'>} */
    _setClipboardBrowser({value}) {
        this._clipboardReader.browser = value;
    }

    /** @type {import('offscreen').ApiHandler<'databasePrepareOffscreen'>} */
    _prepareDatabaseHandler() {
        if (this._prepareDatabasePromise !== null) {
            return this._prepareDatabasePromise;
        }
        this._prepareDatabasePromise = (async () => {
            await this._invokeDictionaryWorker('databasePrepareOffscreen', {});
        })();
        this._prepareDatabasePromise.finally(() => {
            this._prepareDatabasePromise = null;
        }).catch(() => {
            // NOP
        });
        return this._prepareDatabasePromise;
    }

    /** @type {import('offscreen').ApiHandler<'setTermContentOptimizationHoldOffscreen'>} */
    _setTermContentOptimizationHoldHandler() {
        const state = this._termContentOptimizationControl.state;
        if (state !== null) { this._dictionaryWorkerClient.notifyTermContentOptimizationState(state); }
    }

    /**
     * @returns {Promise<void>}
     */
    async _ensureDatabasePrepared() {
        await /** @type {Promise<void>} */ (this._prepareDatabaseHandler());
    }

    /** @type {import('offscreen').ApiHandler<'getDictionaryInfoOffscreen'>} */
    async _getDictionaryInfoHandler() {
        return await this._invokeDictionaryWorker('getDictionaryInfoOffscreen', {});
    }

    /** @type {import('offscreen').ApiHandler<'getDictionaryMaintenanceStatusOffscreen'>} */
    async _getDictionaryMaintenanceStatusHandler(params) {
        return await this._dictionaryWorkerClient.invoke('getDictionaryMaintenanceStatusOffscreen', params);
    }

    /** @type {import('offscreen').ApiHandler<'databaseRefreshOffscreen'>} */
    async _refreshDatabaseHandler() {
        await this._invokeDictionaryWorker('databaseRefreshOffscreen', {});
    }

    /** @type {import('offscreen').ApiHandler<'getDatabaseRuntimeStateOffscreen'>} */
    async _getDatabaseRuntimeStateHandler() {
        return await this._invokeDictionaryWorker('getDatabaseRuntimeStateOffscreen', {});
    }

    /** @type {import('offscreen').ApiHandler<'databaseSetSuspendedOffscreen'>} */
    async _setDatabaseSuspendedHandler({suspended}) {
        await this._invokeDictionaryWorker('databaseSetSuspendedOffscreen', {suspended});
    }

    /** @type {import('offscreen').ApiHandler<'databasePurgeOffscreen'>} */
    async _purgeDatabaseHandler() {
        return await this._invokeDictionaryWorker('databasePurgeOffscreen', {});
    }

    /** @type {import('offscreen').ApiHandler<'deleteDictionaryOffscreen'>} */
    async _deleteDictionaryHandler(params) {
        await this._invokeDictionaryWorker('deleteDictionaryOffscreen', params);
    }

    /** @type {import('offscreen').ApiHandler<'replaceDictionaryTitleOffscreen'>} */
    async _replaceDictionaryTitleHandler(params) {
        await this._invokeDictionaryWorker('replaceDictionaryTitleOffscreen', params);
    }

    /** @type {import('offscreen').ApiHandler<'getDictionaryCountsOffscreen'>} */
    async _getDictionaryCountsHandler({dictionaryNames, getTotal}) {
        return await this._invokeDictionaryWorker('getDictionaryCountsOffscreen', {dictionaryNames, getTotal});
    }

    /** @type {import('offscreen').ApiHandler<'getDictionaryTermProbeOffscreen'>} */
    async _getDictionaryTermProbeHandler({dictionaryTitle}) {
        return await this._invokeDictionaryWorker('getDictionaryTermProbeOffscreen', {dictionaryTitle});
    }

    /** @type {import('offscreen').ApiHandler<'findTermsBulkOffscreen'>} */
    async _findTermsBulkHandler({termList, dictionaryNames, matchType}) {
        return await this._invokeDictionaryWorker('findTermsBulkOffscreen', {termList, dictionaryNames, matchType});
    }

    /** @type {import('offscreen').ApiHandler<'warmTermLookupCachesOffscreen'>} */
    async _warmTermLookupCachesHandler({dictionaryNames}) {
        await this._invokeDictionaryWorker('warmTermLookupCachesOffscreen', {dictionaryNames});
    }

    /** @type {import('offscreen').ApiHandler<'debugDictionaryStorageStateOffscreen'>} */
    async _debugDictionaryStorageStateHandler() {
        return await this._invokeDictionaryWorker('debugDictionaryStorageStateOffscreen', {});
    }

    /**
     * @param {{text: string, dictionaryNames: string[]}} params
     * @returns {Promise<unknown>}
     */
    async _debugDictionaryLookupStateHandler({text, dictionaryNames}) {
        return await this._invokeDictionaryWorker('debugDictionaryLookupStateOffscreen', {text, dictionaryNames});
    }

    /** @type {import('offscreen').ApiHandler<'databaseGetMediaOffscreen'>} */
    async _getMediaHandler({targets}) {
        return await this._invokeDictionaryWorker('databaseGetMediaOffscreen', {targets});
    }

    /** @type {import('offscreen').ApiHandler<'findKanjiOffscreen'>} */
    async _findKanjiHandler({text, options}) {
        return await this._invokeDictionaryWorker('findKanjiOffscreen', {text, options});
    }

    /** @type {import('offscreen').ApiHandler<'findTermsOffscreen'>} */
    async _findTermsHandler({mode, text, options}) {
        return await this._invokeDictionaryWorker('findTermsOffscreen', {mode, text, options});
    }

    /** @type {import('offscreen').McApiHandler<'findTermsStructuredOffscreen'>} */
    async _findTermsStructuredHandler({mode, text, options, responseLimit}) {
        return await this._invokeDictionaryWorker('findTermsStructuredOffscreen', {mode, text, options, ...(typeof responseLimit === 'number' ? {responseLimit} : {})});
    }

    /** @type {import('offscreen').ApiHandler<'getTermFrequenciesOffscreen'>} */
    async _getTermFrequenciesHandler({termReadingList, dictionaries}) {
        return await this._invokeDictionaryWorker('getTermFrequenciesOffscreen', {termReadingList, dictionaries});
    }

    /** @type {import('offscreen').ApiHandler<'clearDatabaseCachesOffscreen'>} */
    async _clearDatabaseCachesHandler() {
        await this._invokeDictionaryWorker('clearDatabaseCachesOffscreen', {});
    }

    /** @type {import('extension').ChromeRuntimeOnMessageCallback<import('offscreen').ApiMessageAny>} */
    _onMessage({action, params, optimizationState}, sender, callback) {
        if (action === 'getDictionaryMaintenanceStatusOffscreen') {
            if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('sw.js')) { return false; }
        } else {
            (this._termContentOptimizationControl ??= new TermContentOptimizationControl()).accept(optimizationState);
        }
        return invokeApiMapHandler(this._apiMap, action, params, [], callback);
    }

    /**
     * Serializes port registration so concurrent startup/controllerchange/SW-recovery
     * calls cannot register out-of-order ports or close a newly active channel.
     * @param {boolean} [forceReregister] Whether a concurrent caller requires a fresh registration pass (e.g. controllerchange).
     */
    async _createAndRegisterPort(forceReregister = false) {
        if (this._registerPortPromise !== null) {
            if (forceReregister === true) {
                this._registerPortPending = true;
            }
            await this._registerPortPromise;
            return;
        }
        const run = (async () => {
            do {
                this._registerPortPending = false;
                try {
                    await this._createAndRegisterPortOnce();
                } catch (error) {
                    if (!this._registerPortPending) {
                        throw error;
                    }
                }
            } while (this._registerPortPending);
        })();
        this._registerPortPromise = run;
        try {
            await run;
        } finally {
            if (this._registerPortPromise === run) {
                this._registerPortPromise = null;
                this._registerPortPending = false;
            }
        }
    }

    /** */
    async _createAndRegisterPortOnce() {
        const mc = new MessageChannel();
        mc.port1.onmessage = this._onMcMessage.bind(this);
        mc.port1.onmessageerror = this._onMcMessageError.bind(this);
        const lookupMc = new MessageChannel();
        const portsToRegister = [mc.port2, lookupMc.port2];
        try {
            await this._api.registerOffscreenPort(portsToRegister);
        } catch (error) {
            try {
                mc.port1.close();
            } catch (_) {
                // NOP
            }
            try {
                mc.port2.close();
            } catch (_) {
                // NOP
            }
            try {
                lookupMc.port1.close();
            } catch (_) {
                // NOP
            }
            try {
                lookupMc.port2.close();
            } catch (_) {
                // NOP
            }
            throw error;
        }
        const previousControlPort = this._currentControlPort;
        this._currentControlPort = mc.port1;
        if (previousControlPort !== null && previousControlPort !== mc.port1) {
            previousControlPort.onmessage = null;
            previousControlPort.onmessageerror = null;
            try {
                previousControlPort.close();
            } catch (_) {
                // NOP
            }
        }
        void this._invokeDictionaryWorker('connectDirectLookupPort', {}, [lookupMc.port1]).catch(() => {
            try {
                lookupMc.port1.close();
            } catch (_) {
                // NOP
            }
            if (this._currentControlPort === mc.port1) {
                try {
                    mc.port1.postMessage({directLookupClosed: true});
                } catch (_) {
                    // Control port may already be closed.
                }
            }
        });
    }

    /** @type {import('offscreen').McApiHandler<'connectToDatabaseWorker'>} */
    async _connectToDatabaseWorkerHandler(_params, ports) {
        if (ports.length === 0) {
            return;
        }
        await this._invokeDictionaryWorker('connectToDatabaseWorker', {}, [ports[0]]);
    }

    /** @type {import('offscreen').McApiHandler<'connectDirectLookupPort'>} */
    async _connectDirectLookupPortHandler(_params, ports) {
        if (ports.length === 0) {
            return;
        }
        await this._invokeDictionaryWorker('connectDirectLookupPort', {}, [ports[0]]);
    }

    /** @type {import('offscreen').McApiHandler<'importDictionaryOffscreen'>} */
    _importDictionaryOffscreenHandler({archiveContent, details, operationId}, ports) {
        if (ports.length === 0) {
            throw new Error('Offscreen import response port missing');
        }
        const relay = createImportResponsePortRelay(ports[0]);
        void this._invokeDictionaryWorker(
            'importDictionaryOffscreen',
            {archiveContent, details, operationId},
            [relay.workerPort],
        ).then(() => {
            relay.onWorkerSettled();
        }).catch((error) => {
            relay.reportWorkerError(error);
        });
    }

    /** @type {import('offscreen').ApiHandler<'cancelDictionaryImportOffscreen'>} */
    async _cancelDictionaryImportHandler(params) {
        return /** @type {import('offscreen').ImportOperationStatus|void} */ (await this._invokeDictionaryWorker('cancelDictionaryImportOffscreen', params ?? {}));
    }

    /** @type {import('offscreen').ApiHandler<'sanitizeCSSOffscreen'>} */
    _sanitizeCSSOffscreen(params) {
        return sanitizeCSS(params.css);
    }

    /**
     * @param {string} action
     * @param {import('core').SerializableObject} params
     * @param {Transferable[]} [transferables]
     * @returns {Promise<any>}
     */
    _invokeDictionaryWorker(action, params, transferables = []) {
        return this._dictionaryWorkerClient.invoke(action, {
            ...params, ...(this._termContentOptimizationControl?.state ? {optimizationState: this._termContentOptimizationControl.state} : {}),
        }, transferables);
    }

    /**
     * @param {MessageEvent<import('offscreen').McApiMessageAny>} event
     */
    _onMcMessage(event) {
        const {id, action, params, optimizationState} = /** @type {import('offscreen').McApiRequest} */ (event.data);
        (this._termContentOptimizationControl ??= new TermContentOptimizationControl()).accept(optimizationState);
        const responsePortValue = event.currentTarget;
        if (responsePortValue === null || typeof Reflect.get(responsePortValue, 'postMessage') !== 'function' || typeof id !== 'number') { return; }
        const responsePort = /** @type {MessagePort} */ (responsePortValue);
        const acceptanceTimeoutId = action === 'findTermsStructuredOffscreen' ?
            globalThis.setTimeout(() => {
                try {
                    responsePort.postMessage({id, accepted: true});
                } catch (_) {
                // The control port may have rotated while the lookup was running.
                }
            }, structuredLookupAcceptanceDelayMs) :
            null;
        /**
         * @param {import('core').Response<unknown>} response
         */
        const callback = (response) => {
            if (acceptanceTimeoutId !== null) {
                globalThis.clearTimeout(acceptanceTimeoutId);
            }
            try {
                responsePort.postMessage({id, ...response});
            } catch (_) {
                // The control port may have rotated while the action was running.
            }
        };
        invokeApiMapHandler(
            this._mcApiMap,
            action,
            params,
            [event.ports],
            callback,
            () => { callback({error: ExtensionError.serialize(new Error(`Unknown offscreen control action: ${action}`))}); },
        );
    }

    /**
     * @param {MessageEvent<import('offscreen').McApiMessageAny>} event
     */
    _onMcMessageError(event) {
        const error = new ExtensionError('Offscreen: Error receiving message via postMessage');
        error.data = event;
        log.error(error);
    }
}
