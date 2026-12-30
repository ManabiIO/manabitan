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

import {createDictionaryImportBusyError} from '../core/dictionary-import-busy-error.js';
import {ExtensionError} from '../core/extension-error.js';
import {log} from '../core/log.js';
import {reportDiagnostics} from '../core/diagnostics-reporter.js';
import {arrayBufferToBase64} from '../data/array-buffer-util.js';
import {DictionaryDatabase} from '../dictionary/dictionary-database.js';
import {DictionaryImporter} from '../dictionary/dictionary-importer.js';
import {DictionaryImporterMediaLoader} from '../dictionary/dictionary-importer-media-loader.js';
import {prewarmDenseZipCdWasm} from '../dictionary/dense-zip-directory.js';
import {TermContentIdleScheduler} from '../dictionary/term-content-idle-scheduler.js';
import {compileTermBankWasmModule, prewarmParallelTermBankParser} from '../dictionary/term-bank-wasm-parser.js';
import {loadNativeLookupChecks} from '../dictionary/term-lookup-native-validation.js';
import {prewarmZipMediaWasm} from '../dictionary/zip-media-wasm-validator.js';
import {Translator} from '../language/translator.js';
import {termContentOptimizationNotificationId, TermContentOptimizationControl} from './term-content-optimization-control.js';
import {getDictionaryRuntimeActionPolicy} from './dictionary-runtime-action-policy.js';

/**
 * @typedef {{id: number, action: string, optimizationState?: import('offscreen').TermContentOptimizationState, params?: import('core').SerializableObject}} WorkerRequest
 * @typedef {{id: typeof termContentOptimizationNotificationId, optimizationState: import('offscreen').TermContentOptimizationState}} WorkerOptimizationNotification
 * @typedef {{id: number, result?: unknown, error?: import('core').SerializedError}} WorkerResponse
 */

export class OffscreenDictionaryWorkerHandler {
    constructor() {
        /** @type {DictionaryDatabase} */
        this._dictionaryDatabase = new DictionaryDatabase();
        /** @type {Translator} */
        this._translator = new Translator(this._dictionaryDatabase);
        /** @type {?Promise<void>} */
        this._prepareDatabasePromise = null;
        /** @type {boolean} */
        this._databaseReady = false;
        /** @type {boolean} */
        this._databaseSuspended = false;
        /** @type {DictionaryImporterMediaLoader} */
        this._mediaLoader = new DictionaryImporterMediaLoader();
        /** @type {MessagePort|null} */
        this._directLookupPort = null;
        /** @type {Promise<void>} */
        this._requestQueue = Promise.resolve();
        /** @type {Set<Promise<void>>} */
        this._activeConcurrentLookupPromises = new Set();
        /** @type {number} */
        this._queuedExclusiveRequestCount = 0;
        /** @type {number} */
        this._queuedImportRequestCount = 0;
        /** @type {Map<string, {status: import('offscreen').ImportOperationStatus, abortController: AbortController, updatedAt: number}>} */
        this._importOperations = new Map();
        /** @type {Map<string, number>} Cancellation can overtake admission on a different browser channel. */
        this._pendingImportCancellations = new Map();
        /** @type {string} */
        this._importWorkerGeneration = crypto.randomUUID();
        /** @type {number} */
        this._retiredImportIssuedAt = 0;
        /** @type {AbortController|null} */
        this._activeImportAbortController = null;
        /**
         *
         */
        this._termContentOptimizationControl = new TermContentOptimizationControl();
        /** @type {Set<string>} */
        this._termContentOptimizationOwners = new Set();
        /** @type {Set<string>} */
        this._failedLookupWarmGenerations = new Set();
        /**
         *
         */
        this._termContentIdleScheduler = new TermContentIdleScheduler({
            runStep: (/** @type {AbortSignal} */ signal) => this._runOnlineContentOptimizationStep(signal),
            onError: (error) => log.error(error),
        });
        this._termContentIdleScheduler.setHold('!backend-startup', true);
    }

    /** */
    prepare() {
        self.addEventListener('message', this._onMessage.bind(this), false);
        self.addEventListener('messageerror', this._onMessageError.bind(this), false);
    }

    /**
     * @returns {Promise<void>}
     */
    async _ensureDatabasePrepared() {
        if (this._databaseSuspended) {
            throw new Error('Dictionary database access is suspended while import is in progress');
        }
        if (this._prepareDatabasePromise !== null) {
            await this._prepareDatabasePromise;
            return;
        }
        // Connection availability alone does not establish translator readiness.
        if (this._databaseReady && this._dictionaryDatabase.isPrepared()) {
            return;
        }
        this._databaseReady = false;
        this._prepareDatabasePromise = (async () => {
            if (!this._dictionaryDatabase.isPrepared()) {
                await this._dictionaryDatabase.prepare();
            }
            if (this._databaseSuspended) {
                if (this._dictionaryDatabase.isPrepared()) {
                    await this._dictionaryDatabase.close();
                }
                throw new Error('Dictionary database access is suspended while import is in progress');
            }
            this._translator.prepare();
            this._databaseReady = true;
            if (this._dictionaryDatabase.hasCommittedDictionaries?.() === false) {
                // Match DictionaryDatabase's eager first-import worker prewarm
                // on empty profiles so the initial import starts immediately.
                void prewarmParallelTermBankParser({}, {firstImport: true});
                void prewarmDenseZipCdWasm(compileTermBankWasmModule);
                void compileTermBankWasmModule().then((wasmModule) => prewarmZipMediaWasm(wasmModule)).catch(() => {});
                void loadNativeLookupChecks();
                void this._dictionaryDatabase.prewarmGenerationMediaImportWorker?.();
            }
            this._termContentIdleScheduler.setHold('!database-lifecycle', false);
            this._termContentIdleScheduler.wake();
        })();
        try {
            await this._prepareDatabasePromise;
        } finally {
            this._prepareDatabasePromise = null;
        }
    }

    /**
     * Executes only one bounded optimizer step; it never enters the RPC queue.
     * @param {AbortSignal} signal
     * @returns {Promise<{pending: boolean, retryAt?: number}>}
     */
    async _runOnlineContentOptimizationStep(signal) {
        if (signal.aborted || this._databaseSuspended || !this._databaseReady) { return {pending: false}; }
        if (!this._dictionaryDatabase.isPrepared()) { return {pending: false}; }
        const runStep = /** @type {unknown} */ (Reflect.get(this._dictionaryDatabase, 'runOnlineContentOptimizationStep'));
        if (typeof runStep !== 'function') { return {pending: false}; }
        const run = /** @type {(signal: AbortSignal) => Promise<{pending: boolean, retryAt?: number}>} */ (runStep);
        return await run.call(this._dictionaryDatabase, signal);
    }

    /**
     * @param {import('offscreen').TermContentOptimizationState|undefined} state
     */
    _applyTermContentOptimizationState(state) {
        if (!this._termContentOptimizationControl.accept(state)) { return; }
        const desired = new Set(state?.ownerIds);
        // Keep one incoming hold before releasing obsolete owners. Adding the
        // entire old+new union can exceed the scheduler's bounded hold registry.
        this._termContentIdleScheduler.setHold('!backend-startup', state?.ready !== true);
        const incoming = desired.values().next().value;
        if (typeof incoming === 'string') { this._termContentIdleScheduler.setHold(incoming, true); }
        for (const ownerId of this._termContentOptimizationOwners) {
            if (!desired.has(ownerId)) { this._termContentIdleScheduler.setHold(ownerId, false); }
        }
        for (const ownerId of desired) { this._termContentIdleScheduler.setHold(ownerId, true); }
        this._termContentOptimizationOwners = desired;
    }

    /** Abort/join private staging I/O before changing database resource ownership. */
    async _joinTermContentOptimization() {
        this._termContentIdleScheduler.setHold('!database-lifecycle', true);
        await this._termContentIdleScheduler.preemptAndJoin();
    }

    /**
     * @param {MessageEvent<WorkerRequest|WorkerOptimizationNotification>} event
     * @param {MessagePort|null} [replyPort=null]
     */
    _onMessage(event, replyPort = null) {
        if (event.data.id === termContentOptimizationNotificationId) {
            try {
                this._applyTermContentOptimizationState(event.data.optimizationState);
            } catch (error) {
                reportDiagnostics('term-content-optimization-control-deferred', {error: error instanceof Error ? error.message : String(error)});
            }
            return;
        }
        const request = /** @type {MessageEvent<WorkerRequest>} */ (event);
        const action = request.data.action;
        const postReply = (/** @type {unknown} */ payload) => {
            if (replyPort !== null) {
                try {
                    replyPort.postMessage(payload);
                } catch (_) {
                    // Direct lookup port may have closed.
                }
            } else {
                self.postMessage(payload);
            }
        };
        const policy = getDictionaryRuntimeActionPolicy(action);
        if (policy.concurrency === 'observation') {
            // Bypass foreground admissions and control-state reconciliation.
            // The snapshot itself checks whether a transition is in flight.
            void this._onMessageAsync(request, () => {}, replyPort).catch((error) => log.error(error));
            return;
        }
        this._applyTermContentOptimizationState(/** @type {import('offscreen').TermContentOptimizationState|undefined} */ (
            request.data.optimizationState ?? request.data.params?.optimizationState
        ));
        if (policy.concurrency === 'cancellation') {
            const releaseMaintenanceAdmission = request.data.params?.lookupOnly === true ?
                () => {} :
                this._termContentIdleScheduler.foregroundStarted();
            void this._onMessageAsync(request, releaseMaintenanceAdmission, replyPort).catch((error) => {
                releaseMaintenanceAdmission();
                log.error(error);
            });
            return;
        }
        // This synchronous fence terminates the disposable trainer before a
        // lookup, mutation, or import reaches its regular owner/queue.
        const releaseMaintenanceAdmission = policy.preemptsMaintenance === false ?
            () => {} :
            this._termContentIdleScheduler.foregroundStarted();
        if (policy.concurrency === 'streamed-import') {
            try {
                this._admitImportOperation(request.data.params?.operationId);
            } catch (error) {
                releaseMaintenanceAdmission();
                const port = request.ports[0];
                if (port) {
                    this._postImportError(port, error);
                    port.close();
                }
                postReply({id: request.data.id, error: ExtensionError.serialize(error)});
                return;
            }
            ++this._queuedImportRequestCount;
        }
        if (
            policy.concurrency === 'lookup' &&
            (this._queuedImportRequestCount > 0 || this._activeImportAbortController !== null)
        ) {
            releaseMaintenanceAdmission();
            const id = request.data.id;
            postReply({
                id,
                error: ExtensionError.serialize(createDictionaryImportBusyError(action)),
            });
            return;
        }
        if (
            policy.rejectDuringImport === true &&
            (this._queuedImportRequestCount > 0 || this._activeImportAbortController !== null)
        ) {
            releaseMaintenanceAdmission();
            postReply({
                id: request.data.id,
                error: ExtensionError.serialize(createDictionaryImportBusyError(action)),
            });
            return;
        }
        if (
            policy.concurrency === 'lookup' &&
            this._queuedExclusiveRequestCount === 0 &&
            this._activeImportAbortController === null
        ) {
            this._startConcurrentLookup(request, releaseMaintenanceAdmission, replyPort);
            return;
        }
        if (policy.concurrency === 'lookup') {
            // Preserve ordering with mutations that were already queued, but
            // do not turn reads waiting behind that mutation into additional
            // exclusive work. Once the mutation drains, all adjacent reads can
            // fan out and a later mutation will wait for the active read set.
            this._requestQueue = this._requestQueue
                .then(() => {
                    this._startConcurrentLookup(request, releaseMaintenanceAdmission, replyPort);
                })
                .catch((error) => {
                    releaseMaintenanceAdmission();
                    log.error(error);
                });
            return;
        }
        ++this._queuedExclusiveRequestCount;
        this._requestQueue = this._requestQueue
            .then(async () => {
                const activeLookupPromises = [...this._activeConcurrentLookupPromises];
                if (activeLookupPromises.length > 0) {
                    await Promise.allSettled(activeLookupPromises);
                }
                await this._onMessageAsync(request, releaseMaintenanceAdmission, replyPort);
            })
            .catch((error) => {
                releaseMaintenanceAdmission();
                log.error(error);
            })
            .finally(() => {
                --this._queuedExclusiveRequestCount;
            });
    }

    /**
     * @param {MessageEvent<WorkerRequest>} event
     * @param {() => void} releaseMaintenanceAdmission
     * @param {MessagePort|null} [replyPort=null]
     * @returns {void}
     */
    _startConcurrentLookup(event, releaseMaintenanceAdmission, replyPort = null) {
        const lookupPromise = this._onMessageAsync(event, releaseMaintenanceAdmission, replyPort);
        this._activeConcurrentLookupPromises.add(lookupPromise);
        void lookupPromise
            .catch((error) => {
                log.error(error);
            })
            .finally(() => {
                this._activeConcurrentLookupPromises.delete(lookupPromise);
            });
    }

    /**
     * @param {MessageEvent<WorkerRequest>} event
     * @param {() => void} releaseMaintenanceAdmission
     * @param {MessagePort|null} [replyPort=null]
     */
    async _onMessageAsync(event, releaseMaintenanceAdmission = () => {}, replyPort = null) {
        const {id, action, params} = event.data;
        /** @type {WorkerResponse} */
        const response = {id};
        try {
            response.result = await this._invokeAction(action, params ?? {}, [...event.ports]);
        } catch (e) {
            response.error = ExtensionError.serialize(e);
        }
        try {
            if (replyPort !== null) {
                try {
                    replyPort.postMessage(response);
                } catch (error) {
                    try {
                        replyPort.postMessage({id, error: this._serializeTransportSafeError(error)});
                    } catch (_) {
                        // Direct lookup port may have closed.
                    }
                }
            } else {
                try {
                    self.postMessage(response);
                } catch (error) {
                    // Retry only delivery, never the action: a mutation may already
                    // have committed. A second transport failure reaches the owner.
                    self.postMessage({id, error: this._serializeTransportSafeError(error)});
                }
            }
        } finally {
            releaseMaintenanceAdmission();
        }
    }

    /**
     * @param {unknown} error
     * @returns {import('core').SerializedError1}
     */
    _serializeTransportSafeError(error) {
        const serialized = ExtensionError.serialize(error);
        if (serialized.hasValue) {
            return {name: 'Error', message: 'Dictionary worker encountered an unserializable error', stack: ''};
        }
        const {name, message, stack} = serialized;
        // Diagnostic data and arbitrary thrown values need not be cloneable.
        return {name, message, stack};
    }

    /**
     * @param {MessageEvent<WorkerRequest>} event
     */
    _onMessageError(event) {
        const error = new ExtensionError('Offscreen dictionary worker: Error receiving message');
        error.data = event;
        log.error(error);
    }

    /**
     * @param {string} action
     * @throws {Error}
     */
    _assertDatabaseAvailable(action) {
        if (this._databaseSuspended) {
            throw new Error(`Cannot execute ${action}: dictionary database access is suspended while import is in progress`);
        }
    }

    /**
     * @param {MessagePort} port
     * @param {unknown} progress
     * @returns {boolean}
     */
    _postImportProgress(port, progress) {
        return this._postImportPortMessage(port, {type: 'progress', progress});
    }

    /**
     * @param {MessagePort} port
     * @param {unknown} result
     * @returns {boolean}
     */
    _postImportComplete(port, result) {
        return this._postImportPortMessage(port, {type: 'complete', result});
    }

    /**
     * @param {MessagePort} port
     * @param {unknown} error
     * @returns {boolean}
     */
    _postImportError(port, error) {
        if (this._postImportPortMessage(port, {
            type: 'error',
            error: ExtensionError.serialize(error),
        })) { return true; }
        // Preserve rich errors when possible, but do not strand the caller
        // because diagnostic data cannot cross the message-port boundary.
        return this._postImportPortMessage(port, {
            type: 'error',
            error: this._serializeTransportSafeError(error),
        });
    }

    /**
     * @param {MessagePort} port
     * @param {unknown} message
     * @returns {boolean}
     */
    _postImportPortMessage(port, message) {
        try {
            port.postMessage(message);
            return true;
        } catch (error) {
            log.warn(error);
            return false;
        }
    }

    /**
     * @returns {boolean} Whether the consumed import should start cancelled.
     */
    _consumeQueuedImportRequest() {
        if (this._queuedImportRequestCount > 0) {
            --this._queuedImportRequestCount;
        }
        return false;
    }

    /**
     * @param {string} operationId
     * @returns {number|null}
     */
    _getValidImportOperationIssuedAt(operationId) {
        const issuedAt = Number(operationId.split(':', 1)[0]);
        const now = Date.now();
        return /^[0-9]{13}:[a-zA-Z0-9_-]{1,64}$/.test(operationId) && issuedAt <= now && issuedAt > now - 10 * 60 * 1000 ? issuedAt : null;
    }

    /**
     * @param {unknown} operationId
     * @throws {Error}
     */
    _admitImportOperation(operationId) {
        const issuedAt = typeof operationId === 'string' ? this._getValidImportOperationIssuedAt(operationId) : null;
        if (typeof operationId !== 'string' || issuedAt === null) {
            throw new Error('Invalid dictionary import operation ID');
        }
        this._pruneImportOperations();
        if (this._pendingImportCancellations.has(operationId)) { throw new Error('Dictionary import cancelled before admission'); }
        if (this._importOperations.has(operationId)) { throw new Error('Duplicate dictionary import operation ID'); }
        if (issuedAt <= this._retiredImportIssuedAt) { throw new Error('Dictionary import operation ID was retired'); }
        if (this._importOperations.size >= 128) {
            const settled = [...this._importOperations.entries()]
                .filter(([, operation]) => !['queued', 'running'].includes(operation.status.state))
                .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
            if (settled.length === 0) { throw new Error('Dictionary import operation registry is full'); }
            const [id] = settled[0];
            // Reject IDs behind the retirement horizon even after their receipt
            // is evicted. This conservatively rejects stale, not-yet-admitted IDs.
            const retiredIssuedAt = Math.max(this._retiredImportIssuedAt, Number(id.split(':', 1)[0]));
            if (issuedAt <= retiredIssuedAt) { throw new Error('Dictionary import operation ID was retired'); }
            this._importOperations.delete(id);
            this._retiredImportIssuedAt = retiredIssuedAt;
        }
        this._importOperations.set(operationId, {
            status: {operationId, workerGeneration: this._importWorkerGeneration, state: 'queued'},
            abortController: new AbortController(),
            updatedAt: Date.now(),
        });
    }

    /** */
    _pruneImportOperations() {
        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const [id, issuedAt] of this._pendingImportCancellations) {
            if (issuedAt <= cutoff) { this._pendingImportCancellations.delete(id); }
        }
        for (const [id, operation] of this._importOperations) {
            if (operation.updatedAt < cutoff && !['queued', 'running'].includes(operation.status.state)) {
                this._importOperations.delete(id);
            }
        }
    }

    /**
     * Retain only the admission fence, not a fabricated cancelled outcome: an
     * unknown operation may already have published in a previous worker.
     * @param {string} operationId
     */
    _cancelUnadmittedImportOperation(operationId) {
        const issuedAt = this._getValidImportOperationIssuedAt(operationId);
        if (issuedAt === null || issuedAt <= this._retiredImportIssuedAt) { return; }
        if (this._pendingImportCancellations.has(operationId)) { return; }
        if (this._pendingImportCancellations.size >= 128) {
            let oldestId = '';
            let oldestIssuedAt = Number.POSITIVE_INFINITY;
            for (const [id, time] of this._pendingImportCancellations) {
                if (time >= oldestIssuedAt) { continue; }
                oldestId = id;
                oldestIssuedAt = time;
            }
            this._pendingImportCancellations.delete(oldestId);
            // Eviction cannot make a cancelled ID admissible again. Reuse the
            // existing conservative retirement horizon for all older IDs.
            this._retiredImportIssuedAt = Math.max(this._retiredImportIssuedAt, oldestIssuedAt);
        }
        this._pendingImportCancellations.set(operationId, issuedAt);
    }

    /**
     * @param {string} operationId
     * @param {unknown} workerGeneration
     * @returns {Promise<import('offscreen').ImportOperationStatus>}
     */
    async _getImportOperationStatus(operationId, workerGeneration) {
        this._pruneImportOperations();
        const operation = this._importOperations.get(operationId);
        if (operation && (typeof workerGeneration !== 'string' || workerGeneration === this._importWorkerGeneration)) { return operation.status; }
        const unknown = {operationId, workerGeneration: this._importWorkerGeneration, state: /** @type {const} */ ('unknown')};
        // A stale worker receipt cannot authorize an operation still owned here.
        // In particular, do not reconcile its uncommitted summary during import.
        if (operation && ['queued', 'running'].includes(operation.status.state)) { return unknown; }
        if (
            !/^[0-9]{13}:[a-zA-Z0-9_-]{1,64}$/.test(operationId) ||
            this._databaseSuspended ||
            this._queuedExclusiveRequestCount > 0 ||
            this._queuedImportRequestCount > 0 ||
            this._activeImportAbortController !== null
        ) { return unknown; }
        try {
            await this._ensureDatabasePrepared();
            const receipt = this._dictionaryDatabase.getPublishedDictionaryImport(operationId);
            if (receipt?.result?.storageImportOperationId !== operationId || receipt.outcome?.status !== 'published') { return unknown; }
            return {
                operationId,
                workerGeneration: this._importWorkerGeneration,
                state: 'completed',
                published: true,
                outcome: receipt.outcome,
                result: {...receipt, errors: receipt.errors.map((error) => ExtensionError.serialize(error))},
            };
        } catch (_) {
            return unknown;
        }
    }

    /**
     * @param {import('dictionary-importer').ImportDetails} details
     * @param {ArrayBuffer|Blob|null} archiveContent
     * @param {MessagePort} port
     * @param {string} operationId
     * @returns {Promise<void>}
     */
    async _importDictionaryOffscreen(details, archiveContent, port, operationId) {
        const operation = this._importOperations.get(operationId);
        if (!operation) { throw new Error('Dictionary import operation was not admitted'); }
        let queuedRequestAccounted = true;
        /** @type {AbortController|null} */
        let abortController = null;
        let responsePortAvailable = true;
        /**
         * @param {import('dictionary-importer').ProgressData} progress
         */
        const onProgress = (progress) => {
            if (!responsePortAvailable) { return; }
            responsePortAvailable = this._postImportProgress(port, progress);
        };
        try {
            this._assertDatabaseAvailable('importDictionaryOffscreen');
            await this._ensureDatabasePrepared();
            if (this._dictionaryDatabase.getPublishedDictionaryImport?.(operationId)?.result) {
                throw new Error('Duplicate published dictionary import operation ID');
            }
            if (this._activeImportAbortController !== null) {
                throw new Error('A dictionary import is already active');
            }
            abortController = operation.abortController;
            this._activeImportAbortController = abortController;
            this._consumeQueuedImportRequest();
            queuedRequestAccounted = false;
            operation.status.state = 'running';
            const dictionaryImporter = new DictionaryImporter(this._mediaLoader, onProgress, () => abortController?.signal.aborted === true);
            const importPayload = await dictionaryImporter.importDictionary(this._dictionaryDatabase, archiveContent, {...details, operationId});
            const {result, errors, debug, outcome} = importPayload;
            const completion = {
                result,
                errors: errors.map((error) => ExtensionError.serialize(error)),
                ...(typeof outcome === 'undefined' ? {} : {outcome}),
                debug: {
                    usesFallbackStorage: this._dictionaryDatabase.usesFallbackStorage(),
                    openStorageDiagnostics: (
                        typeof this._dictionaryDatabase.getOpenStorageDiagnostics === 'function' ?
                            this._dictionaryDatabase.getOpenStorageDiagnostics() :
                            null
                    ),
                    useImportSession: Reflect.get(details, 'useImportSession') === true,
                    finalizeImportSession: Reflect.get(details, 'finalizeImportSession') === true,
                    importerDebug: debug ?? null,
                },
            };
            const published = outcome ?
                (outcome.status === 'unknown' ? void 0 : outcome.status === 'published') :
                result !== null && typeof result !== 'undefined';
            operation.status = {...operation.status, state: outcome?.status === 'unknown' ? 'unknown' : 'completed', published, result: completion, ...(typeof outcome === 'undefined' ? {} : {outcome})};
            operation.updatedAt = Date.now();
            // Retain publication before cache invalidation or response delivery
            // can fail. Never replay an import to recover a transport response.
            this._translator.clearDatabaseCaches();
            const completionDelivered = this._postImportComplete(port, completion);
            if (!completionDelivered) {
                const error = new Error('Dictionary import completed but its result could not be delivered');
                error.name = 'DictionaryImportTransportError';
                this._postImportError(port, error);
            }
        } catch (error) {
            const hasCompletion = typeof operation.status.result !== 'undefined';
            if (!hasCompletion) {
                operation.status = {...operation.status, state: operation.abortController.signal.aborted ? 'cancelled' : 'failed', error: this._serializeTransportSafeError(error)};
                operation.updatedAt = Date.now();
            }
            if (hasCompletion) {
                const transportError = new Error('Dictionary import completed but terminal handling failed');
                transportError.name = 'DictionaryImportTransportError';
                this._postImportError(port, transportError);
            } else {
                this._postImportError(port, error);
            }
        } finally {
            if (queuedRequestAccounted) {
                this._consumeQueuedImportRequest();
            }
            if (abortController !== null && this._activeImportAbortController === abortController) {
                this._activeImportAbortController = null;
            }
            try {
                port.postMessage({type: 'end'});
            } catch (_) {
                // Ignore end-sentinel failures on dead import response ports.
            }
            try {
                port.close();
            } catch (_) {
                // Ignore close failures for dead import response ports.
            }
        }
    }

    /**
     * @param {string} action
     * @param {import('core').SerializableObject} params
     * @param {MessagePort[]} ports
     * @returns {Promise<unknown>}
     */
    async _invokeAction(action, params, ports) {
        // Streamed imports own rejection, queue accounting, and port closure
        // inside _importDictionaryOffscreen, including suspension failures.
        if (action !== 'importDictionaryOffscreen' && getDictionaryRuntimeActionPolicy(action).requiresDatabase) {
            this._assertDatabaseAvailable(action);
        }
        switch (action) {
            case 'databasePrepareOffscreen':
                await this._ensureDatabasePrepared();
                return;
            case 'getDatabaseRuntimeStateOffscreen':
                return {
                    isPrepared: this._dictionaryDatabase.isPrepared(),
                    usesFallbackStorage: this._dictionaryDatabase.usesFallbackStorage(),
                    openStorageDiagnostics: (
                        typeof this._dictionaryDatabase.getOpenStorageDiagnostics === 'function' ?
                            this._dictionaryDatabase.getOpenStorageDiagnostics() :
                            null
                    ),
                };
            case 'databaseSetSuspendedOffscreen': {
                const suspended = params.suspended === true;
                if (suspended) {
                    this._databaseSuspended = true;
                    await this._joinTermContentOptimization();
                    if (this._prepareDatabasePromise !== null) {
                        try { await this._prepareDatabasePromise; } catch (_) { /* Suspension wins over in-flight open. */ }
                    }
                    this._databaseReady = false;
                    if (this._dictionaryDatabase.isPrepared()) {
                        await this._dictionaryDatabase.close();
                    }
                    this._translator.clearDatabaseCaches();
                    return;
                }
                this._databaseSuspended = false;
                await this._ensureDatabasePrepared();
                return;
            }
            case 'getDictionaryMaintenanceStatusOffscreen':
                return this._getDictionaryMaintenanceStatus(/** @type {import('offscreen').ApiParams<'getDictionaryMaintenanceStatusOffscreen'>} */ (params));
            case 'getDictionaryInfoOffscreen':
                await this._ensureDatabasePrepared();
                return await this._dictionaryDatabase.getDictionaryInfo();
            case 'deleteDictionaryOffscreen':
                await this._termContentIdleScheduler.preemptAndJoin();
                await this._ensureDatabasePrepared();
                try {
                    await this._dictionaryDatabase.deleteDictionary(/** @type {string} */ (params.dictionaryTitle ?? ''), 1000, () => {}, /** @type {string|undefined} */ (params.expectedGenerationId));
                } finally {
                    // A successful or partially failed mutation can change dictionary
                    // metadata; make the next lookup observe the new generation.
                    this._translator.clearDatabaseCaches();
                }
                return;
            case 'replaceDictionaryTitleOffscreen':
                await this._termContentIdleScheduler.preemptAndJoin();
                await this._ensureDatabasePrepared();
                try {
                    await this._dictionaryDatabase.replaceDictionaryTitle(
                        /** @type {string} */ (params.fromDictionaryTitle ?? ''),
                        /** @type {string} */ (params.toDictionaryTitle ?? ''),
                        /** @type {import('dictionary-importer').Summary|null} */ (params.summaryOverride ?? null),
                        /** @type {string|null} */ (params.replacedDictionaryTitle ?? null),
                        /** @type {string|undefined} */ (params.expectedGenerationId),
                    );
                } finally {
                    this._translator.clearDatabaseCaches();
                }
                return;
            case 'getDictionaryCountsOffscreen':
                await this._ensureDatabasePrepared();
                return await this._dictionaryDatabase.getDictionaryCounts(
                    /** @type {string[]} */ (params.dictionaryNames ?? []),
                    params.getTotal === true,
                );
            case 'getDictionaryTermProbeOffscreen':
                await this._ensureDatabasePrepared();
                return await this._dictionaryDatabase.getDictionaryTermProbe(
                    /** @type {string} */ (params.dictionaryTitle ?? ''),
                );
            case 'findTermsBulkOffscreen':
                await this._ensureDatabasePrepared();
                return await this._dictionaryDatabase.findTermsBulk(
                    /** @type {string[]} */ (params.termList ?? []),
                    new Set(/** @type {string[]} */ (params.dictionaryNames ?? [])),
                    /** @type {import('dictionary-database').MatchType} */ (params.matchType ?? 'exact'),
                );
            case 'warmTermLookupCachesOffscreen':
                await this._ensureDatabasePrepared();
                await this._warmTermLookupCaches(/** @type {string[]} */ (params.dictionaryNames ?? []));
                return;
            case 'debugDictionaryStorageStateOffscreen':
                await this._ensureDatabasePrepared();
                {
                    const termRecordStore = Reflect.get(this._dictionaryDatabase, '_termRecordStore');
                    const getShardFileNames = Reflect.get(termRecordStore, 'getShardFileNames');
                    return {
                        dictionaryRows: await this._dictionaryDatabase.debugGetDictionaryRows(),
                        lastReplaceDictionaryTitleDebug: (
                            typeof this._dictionaryDatabase.getLastReplaceDictionaryTitleDebug === 'function' ?
                                this._dictionaryDatabase.getLastReplaceDictionaryTitleDebug() :
                                null
                        ),
                        startupCleanupIncompleteImportsSummary: (
                            typeof this._dictionaryDatabase.getStartupCleanupIncompleteImportsSummary === 'function' ?
                                this._dictionaryDatabase.getStartupCleanupIncompleteImportsSummary() :
                                null
                        ),
                        startupCleanupMissingTermRecordShardsSummary: (
                            typeof this._dictionaryDatabase.getStartupCleanupMissingTermRecordShardsSummary === 'function' ?
                                this._dictionaryDatabase.getStartupCleanupMissingTermRecordShardsSummary() :
                                null
                        ),
                        termRecordShardFileNames: (
                            typeof getShardFileNames === 'function' ?
                                getShardFileNames.call(termRecordStore) :
                                []
                        ),
                    };
                }
            case 'debugDictionaryLookupStateOffscreen':
                await this._ensureDatabasePrepared();
                return await this._debugDictionaryLookupState(
                    /** @type {string} */ (params.text ?? ''),
                    /** @type {string[]} */ (params.dictionaryNames ?? []),
                );
            case 'databasePurgeOffscreen':
                // Join an existing open attempt, but do not require a damaged
                // database to open successfully before the user can reset it.
                if (this._prepareDatabasePromise !== null) {
                    try { await this._prepareDatabasePromise; } catch (_) { /* Explicit reset recovers failed opens. */ }
                }
                await this._joinTermContentOptimization();
                this._databaseReady = false;
                try {
                    return await this._dictionaryDatabase.purge();
                } finally {
                    this._translator.clearDatabaseCaches();
                }
            case 'databaseRefreshOffscreen':
                if (this._prepareDatabasePromise !== null) {
                    try { await this._prepareDatabasePromise; } catch (_) { /* Refresh recovers failed opens. */ }
                }
                await this._joinTermContentOptimization();
                this._databaseReady = false;
                if (this._dictionaryDatabase.isPrepared()) {
                    await this._dictionaryDatabase.close();
                }
                this._translator.clearDatabaseCaches();
                await this._ensureDatabasePrepared();
                return;
            case 'databaseGetMediaOffscreen': {
                await this._ensureDatabasePrepared();
                const targets = /** @type {import('dictionary-database').MediaRequest[]} */ (params.targets ?? []);
                const media = await this._dictionaryDatabase.getMedia(targets);
                return media.map((m) => ({...m, content: arrayBufferToBase64(m.content)}));
            }
            case 'findKanjiOffscreen': {
                await this._ensureDatabasePrepared();
                const options = /** @type {import('offscreen').FindKanjiOptionsOffscreen} */ (params.options);
                /** @type {import('translation').FindKanjiOptions} */
                const modifiedOptions = {
                    ...options,
                    enabledDictionaryMap: new Map(options.enabledDictionaryMap),
                };
                const text = /** @type {string} */ (params.text ?? '');
                return await this._translator.findKanji(text, modifiedOptions);
            }
            case 'findTermsOffscreen': {
                await this._ensureDatabasePrepared();
                const mode = /** @type {import('translator').FindTermsMode} */ (params.mode);
                const text = /** @type {string} */ (params.text ?? '');
                const options = /** @type {import('offscreen').FindTermsOptionsOffscreen} */ (params.options);
                const enabledDictionaryMap = new Map(options.enabledDictionaryMap);
                const excludeDictionaryDefinitions = (
                    options.excludeDictionaryDefinitions !== null ?
                        new Set(options.excludeDictionaryDefinitions) :
                        null
                );
                const textReplacements = options.textReplacements.map((group) => {
                    if (group === null) { return null; }
                    return group.map((opt) => {
                        const {source, flags} = opt.pattern;
                        return {...opt, pattern: new RegExp(source, flags)};
                    });
                });
                /** @type {import('translation').FindTermsOptions} */
                const modifiedOptions = {
                    ...options,
                    enabledDictionaryMap,
                    excludeDictionaryDefinitions,
                    textReplacements,
                };
                return await this._translator.findTerms(mode, text, modifiedOptions);
            }
            case 'findTermsStructuredOffscreen': {
                await this._ensureDatabasePrepared();
                const runFindTerms = () => this._translator.findTerms(
                    /** @type {import('translator').FindTermsMode} */ (params.mode),
                    /** @type {string} */ (params.text ?? ''),
                    /** @type {import('translation').FindTermsOptions} */ (params.options),
                    /** @type {number|undefined} */ (params.responseLimit),
                );
                if (typeof this._dictionaryDatabase.withDirectReadSession === 'function') {
                    return await this._dictionaryDatabase.withDirectReadSession(runFindTerms);
                }
                return await runFindTerms();
            }
            case 'getTermFrequenciesOffscreen':
                await this._ensureDatabasePrepared();
                return await this._translator.getTermFrequencies(
                    /** @type {import('translator').TermReadingList} */ (params.termReadingList ?? []),
                    /** @type {string[]} */ (params.dictionaries ?? []),
                );
            case 'clearDatabaseCachesOffscreen':
                this._translator.clearDatabaseCaches();
                return;
            case 'cancelDictionaryImportOffscreen':
                this._pruneImportOperations();
                {
                    const operationId = typeof params.operationId === 'string' ? params.operationId : '';
                    const operation = this._importOperations.get(operationId);
                    if (params.lookupOnly === true) {
                        return await this._getImportOperationStatus(operationId, params.workerGeneration);
                    }
                    if (operation && ['queued', 'running'].includes(operation.status.state)) {
                        operation.abortController.abort();
                    } else if (!operation) {
                        this._cancelUnadmittedImportOperation(operationId);
                    }
                }
                return;
            case 'importDictionaryOffscreen':
                await this._termContentIdleScheduler.preemptAndJoin();
                if (ports.length === 0) {
                    this._consumeQueuedImportRequest();
                    const operation = this._importOperations.get(/** @type {string} */ (params.operationId));
                    if (operation) {
                        operation.status = {...operation.status, state: 'failed', error: ExtensionError.serialize(new Error('Offscreen import response port missing'))};
                        operation.updatedAt = Date.now();
                    }
                    throw new Error('Offscreen import response port missing');
                }
                await this._importDictionaryOffscreen(
                    /** @type {import('dictionary-importer').ImportDetails} */ (params.details),
                    /** @type {ArrayBuffer|Blob|null} */ (params.archiveContent ?? null),
                    ports[0],
                    /** @type {string} */ (params.operationId),
                );
                return;
            case 'connectToDatabaseWorker':
                await this._ensureDatabasePrepared();
                if (ports.length > 0) {
                    await this._dictionaryDatabase.connectToDatabaseWorker(ports[0], () => this._termContentIdleScheduler.foregroundStarted());
                }
                return;
            case 'connectDirectLookupPort':
                if (ports.length > 0) {
                    const directPort = ports[0];
                    if (this._directLookupPort !== null && this._directLookupPort !== directPort) {
                        this._directLookupPort.onmessage = null;
                        this._directLookupPort.onmessageerror = null;
                        try {
                            this._directLookupPort.close();
                        } catch (_) {
                            // NOP
                        }
                    }
                    this._directLookupPort = directPort;
                    directPort.onmessage = (/** @type {MessageEvent<WorkerRequest>} */ portEvent) => {
                        const data = portEvent.data;
                        if (
                            typeof data !== 'object' ||
                            data === null ||
                            Array.isArray(data) ||
                            typeof data.id !== 'number' ||
                            !Number.isSafeInteger(data.id)
                        ) { return; }
                        if (data.action !== 'findTermsStructuredOffscreen') {
                            try {
                                directPort.postMessage({
                                    id: data.id,
                                    error: ExtensionError.serialize(new Error(`Unsupported direct lookup action: ${String(data.action)}`)),
                                });
                            } catch (_) {
                                // NOP
                            }
                            return;
                        }
                        try {
                            directPort.postMessage({id: data.id, accepted: true});
                        } catch (_) {
                            return;
                        }
                        this._onMessage(portEvent, directPort);
                    };
                    directPort.onmessageerror = (/** @type {MessageEvent<WorkerRequest>} */ portEvent) => {
                        this._onMessageError(portEvent);
                        try {
                            directPort.postMessage({directLookupClosed: true});
                        } catch {
                            // NOP
                        }
                        if (this._directLookupPort === directPort) {
                            this._directLookupPort = null;
                        }
                        directPort.onmessage = null;
                        directPort.onmessageerror = null;
                        try {
                            directPort.close();
                        } catch {
                            // NOP
                        }
                    };
                }
                return;
            default:
                throw new Error(`Unknown action: ${action}`);
        }
    }

    /**
     * @param {import('offscreen').ApiParams<'getDictionaryMaintenanceStatusOffscreen'>} params
     * @returns {import('offscreen').ApiReturn<'getDictionaryMaintenanceStatusOffscreen'>}
     * @throws {TypeError} If the dictionary title or expected generation ID is invalid.
     */
    _getDictionaryMaintenanceStatus({dictionaryTitle, expectedGenerationId, optimizationSessionId, optimizationRevision}) {
        if (typeof dictionaryTitle !== 'string' || dictionaryTitle.length === 0 ||
        (typeof expectedGenerationId !== 'undefined' && (typeof expectedGenerationId !== 'string' || expectedGenerationId.length === 0))) {
            throw new TypeError('Invalid dictionary maintenance status target');
        }
        const control = this._termContentOptimizationControl.state;
        if (control === null || control.sessionId !== optimizationSessionId || control.revision !== optimizationRevision || !control.ready ||
        !this._databaseReady || this._databaseSuspended || this._prepareDatabasePromise !== null ||
        this._queuedExclusiveRequestCount > 0 || this._queuedImportRequestCount > 0 || this._activeImportAbortController !== null) {
            return {dictionaryTitle, generationId: null, strategyVersion: null, phase: null, indexReady: false, workerPending: true, lookupWarmError: null};
        }

        const pendingBefore = this._termContentIdleScheduler.hasPendingWork() || this._activeConcurrentLookupPromises.size > 0;
        const status = this._dictionaryDatabase.getDictionaryMaintenanceStatus(dictionaryTitle);
        const pendingAfter = this._termContentIdleScheduler.hasPendingWork() || this._activeConcurrentLookupPromises.size > 0;
        const workerPending = pendingBefore || pendingAfter;
        if (typeof expectedGenerationId === 'string' && status.generationId !== expectedGenerationId) {
            return {...status, phase: null, indexReady: false, workerPending, lookupWarmError: null};
        }
        const lookupWarmError = status.generationId !== null && this._failedLookupWarmGenerations.has(status.generationId) ?
            'Dictionary lookup cache warm failed' :
null;
        return {...status, workerPending, lookupWarmError};
    }

    /**
     * Attribute a failed warm only to the dictionary generations the worker
     * actually attempted to warm. A successful retry clears those failures.
     * @param {string[]} dictionaryNames
     * @returns {Promise<void>}
     */
    async _warmTermLookupCaches(dictionaryNames) {
        /** @type {Set<string>} */
        const generations = new Set();
        for (const title of dictionaryNames) {
            try {
                const generationId = this._dictionaryDatabase.getLoadedDictionaryGeneration(title);
                if (generationId !== null) { generations.add(generationId); }
            } catch (_) {
                // Failure to observe an identity must not prevent cache warming.
            }
        }
        try {
            await this._dictionaryDatabase.warmTermLookupCaches(dictionaryNames);
        } catch (error) {
            for (const generationId of generations) { this._failedLookupWarmGenerations.add(generationId); }
            throw error;
        }
        for (const generationId of generations) { this._failedLookupWarmGenerations.delete(generationId); }
    }

    /**
     * @param {string} text
     * @param {string[]} dictionaryNames
     * @returns {Promise<unknown>}
     */
    async _debugDictionaryLookupState(text, dictionaryNames) {
        const findDirectTermIds = Reflect.get(this._dictionaryDatabase, '_findDirectTermIds');
        const fetchTermRowsByIds = Reflect.get(this._dictionaryDatabase, '_fetchTermRowsByIds');
        const requireDb = Reflect.get(this._dictionaryDatabase, '_requireDb');
        const ensureRecordDictionariesLoaded = Reflect.get(this._dictionaryDatabase, '_ensureDirectTermIndexesLoaded');
        if (typeof findDirectTermIds !== 'function' || typeof fetchTermRowsByIds !== 'function') {
            return {ok: false, reason: 'debug lookup unavailable', text, dictionaryNames};
        }
        if (typeof ensureRecordDictionariesLoaded === 'function') {
            await ensureRecordDictionariesLoaded.call(this._dictionaryDatabase, dictionaryNames);
        }
        /** @type {Map<number, {dictionary: string, matchSource: string}>} */
        const ids = new Map();
        /** @type {Array<Record<string, unknown>>} */
        const directHits = [];
        const termRecordStore = Reflect.get(this._dictionaryDatabase, '_termRecordStore');
        const getRecordById = Reflect.get(termRecordStore, 'getById');
        const textDecoder = new TextDecoder();
        /** @type {Map<string, Record<string, unknown>>} */
        const sqlRowsByKey = new Map();
        if (typeof requireDb === 'function') {
            try {
                const db = requireDb.call(this._dictionaryDatabase);
                for (const dictionaryNameRaw of dictionaryNames) {
                    const dictionaryName = String(dictionaryNameRaw || '');
                    if (dictionaryName.length === 0) { continue; }
                    const rows = /** @type {Array<Record<string, unknown>>} */ (db.selectObjects(
                        `
                            SELECT
                                dictionary,
                                expression,
                                reading,
                                entryContentId,
                                entryContentOffset,
                                entryContentLength
                            FROM terms
                            WHERE dictionary = $dictionary AND (expression = $text OR reading = $text)
                            LIMIT 10
                        `,
                        {$dictionary: dictionaryName, $text: text},
                    ));
                    for (const row of rows) {
                        const key = this._createDebugTermRowKey(row.dictionary, row.expression, row.reading);
                        if (!sqlRowsByKey.has(key)) {
                            sqlRowsByKey.set(key, {
                                dictionary: row.dictionary ?? null,
                                expression: row.expression ?? null,
                                reading: row.reading ?? null,
                                entryContentId: row.entryContentId ?? null,
                                entryContentOffset: row.entryContentOffset ?? null,
                                entryContentLength: row.entryContentLength ?? null,
                            });
                        }
                    }
                }
            } catch (_) {
                // NOP
            }
        }
        for (const dictionaryNameRaw of dictionaryNames) {
            const dictionaryName = String(dictionaryNameRaw || '');
            if (dictionaryName.length === 0) { continue; }
            const expressionIds = /** @type {number[]} */ (
                findDirectTermIds.call(this._dictionaryDatabase, dictionaryName, text, 'expression')
            );
            const readingIds = /** @type {number[]} */ (
                findDirectTermIds.call(this._dictionaryDatabase, dictionaryName, text, 'reading')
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
        const rowsById = await fetchTermRowsByIds.call(this._dictionaryDatabase, ids.keys());
        /** @type {Array<Record<string, unknown>>} */
        const rowSample = [];
        for (const [id, match] of ids) {
            const row = rowsById.get(id);
            const rawRecord = (typeof getRecordById === 'function') ? getRecordById.call(termRecordStore, id) : null;
            let rawContentPreview = null;
            let decodedContentDebug = null;
            let readErrorDetails = null;
            if (
                rawRecord &&
                typeof rawRecord.entryContentOffset === 'number' &&
                rawRecord.entryContentOffset >= 0 &&
                typeof rawRecord.entryContentLength === 'number' &&
                rawRecord.entryContentLength > 0
            ) {
                try {
                    const bytes = await this._dictionaryDatabase.readRawTermContentBytesForDiagnostics(
                        rawRecord.entryContentOffset,
                        Math.min(rawRecord.entryContentLength, 120),
                    );
                    if (!(bytes instanceof Uint8Array)) {
                        rawContentPreview = '<read-null>';
                        readErrorDetails = this._dictionaryDatabase.getTermContentDiagnostics().opfsReadError;
                    } else {
                        rawContentPreview = textDecoder.decode(bytes).replaceAll(/\s+/g, ' ').slice(0, 120);
                    }
                    const decodedBytes = await this._dictionaryDatabase.readTermEntryContentBytesForDiagnostics(
                        rawRecord.entryContentOffset,
                        rawRecord.entryContentLength,
                        rawRecord.entryContentDictName ?? '',
                    );
                    decodedContentDebug = decodedBytes instanceof Uint8Array ?
                        {
                            length: decodedBytes.byteLength,
                            prefixBytes: [...decodedBytes.subarray(0, 24)],
                            textPrefix: textDecoder.decode(decodedBytes.subarray(0, 120)).replaceAll(/\s+/g, ' ').slice(0, 120),
                        } :
                        {length: null, prefixBytes: null, textPrefix: '<read-null>'};
                } catch (_) {
                    rawContentPreview = '<read-failed>';
                    readErrorDetails = this._dictionaryDatabase.getTermContentDiagnostics().opfsReadError;
                }
            }
            rowSample.push({
                id,
                dictionary: row?.dictionary ?? match.dictionary,
                matchSource: match.matchSource,
                expression: row?.expression ?? '',
                reading: row?.reading ?? '',
                glossaryLength: Array.isArray(row?.glossary) ? row.glossary.length : null,
                rawEntryContentOffset: rawRecord?.entryContentOffset ?? null,
                rawEntryContentLength: rawRecord?.entryContentLength ?? null,
                rawEntryContentDictName: rawRecord?.entryContentDictName ?? null,
                sqlTermRow: sqlRowsByKey.get(this._createDebugTermRowKey(row?.dictionary ?? match.dictionary, row?.expression, row?.reading)) ?? null,
                rawContentPreview,
                decodedContentDebug,
                readErrorDetails,
            });
            if (rowSample.length >= 10) { break; }
        }
        return {
            ok: true,
            text,
            dictionaryNames,
            directHits,
            rowSample,
            termContentDiagnostics: this._dictionaryDatabase.getTermContentDiagnostics(dictionaryNames),
        };
    }

    /**
     * @param {unknown} dictionary
     * @param {unknown} expression
     * @param {unknown} reading
     * @returns {string}
     */
    _createDebugTermRowKey(dictionary, expression, reading) {
        return `${this._debugValueToKeyPart(dictionary)}\u0000${this._debugValueToKeyPart(expression)}\u0000${this._debugValueToKeyPart(reading)}`;
    }

    /**
     * @param {unknown} value
     * @returns {string}
     */
    _debugValueToKeyPart(value) {
        return (
            typeof value === 'string' ||
            typeof value === 'number' ||
            typeof value === 'boolean' ?
                String(value) :
                ''
        );
    }
}

/** Entry point. */
function main() {
    const handler = new OffscreenDictionaryWorkerHandler();
    handler.prepare();
}

main();
