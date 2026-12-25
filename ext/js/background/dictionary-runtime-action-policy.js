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

/**
 * @typedef {'lookup'|'exclusive'|'cancellation'|'streamed-import'|'observation'} DictionaryRuntimeConcurrency
 * @typedef {'interactive'|'standard'|'maintenance'|'streamed-import'} DictionaryRuntimeTimeoutClass
 * @typedef {{
 *   concurrency: DictionaryRuntimeConcurrency,
 *   timeoutClass: DictionaryRuntimeTimeoutClass,
 *   retryable: boolean,
 *   requiresDatabase: boolean,
 *   rejectDuringImport?: boolean,
 *   preemptsMaintenance?: boolean,
 *   allowWorkerRestart?: boolean,
 * }} DictionaryRuntimeActionPolicy
 */

const interactiveLookupPolicy = Object.freeze({
    concurrency: /** @type {const} */ ('lookup'),
    timeoutClass: /** @type {const} */ ('interactive'),
    retryable: true,
    requiresDatabase: true,
});

const standardReadPolicy = Object.freeze({
    concurrency: /** @type {const} */ ('exclusive'),
    timeoutClass: /** @type {const} */ ('standard'),
    retryable: false,
    requiresDatabase: true,
    rejectDuringImport: true,
});

const concurrentStandardReadPolicy = Object.freeze({
    concurrency: /** @type {const} */ ('lookup'),
    timeoutClass: /** @type {const} */ ('standard'),
    retryable: false,
    requiresDatabase: true,
    rejectDuringImport: true,
});

const maintenancePolicy = Object.freeze({
    concurrency: /** @type {const} */ ('exclusive'),
    timeoutClass: /** @type {const} */ ('maintenance'),
    retryable: false,
    requiresDatabase: true,
    rejectDuringImport: true,
});

const cooperativeMaintenanceReadPolicy = Object.freeze({
    concurrency: /** @type {const} */ ('lookup'),
    timeoutClass: /** @type {const} */ ('maintenance'),
    retryable: false,
    requiresDatabase: true,
});

/** @type {Readonly<Record<string, Readonly<DictionaryRuntimeActionPolicy>>>} */
export const dictionaryRuntimeActionPolicies = Object.freeze({
    databasePrepareOffscreen: Object.freeze({
        concurrency: 'exclusive', timeoutClass: 'standard', retryable: false, requiresDatabase: false, rejectDuringImport: true,
    }),
    getDatabaseRuntimeStateOffscreen: Object.freeze({
        preemptsMaintenance: false,
        concurrency: 'exclusive',
        timeoutClass: 'standard',
        retryable: false,
        requiresDatabase: false,
        rejectDuringImport: true,
    }),
    databaseSetSuspendedOffscreen: Object.freeze({
        concurrency: 'exclusive', timeoutClass: 'maintenance', retryable: false, requiresDatabase: false, rejectDuringImport: true,
    }),
    // Summary/health snapshots only read the owning connection and in-memory
    // state. An exclusive metadata read would wait for active cache warming,
    // then make later foreground lookups wait behind that best-effort warm.
    // Keep mutation ordering and import rejection through the read scheduler.
    getDictionaryInfoOffscreen: Object.freeze({...concurrentStandardReadPolicy, preemptsMaintenance: false}),
    // Status probes never enter the foreground or mutation queues.
    getDictionaryMaintenanceStatusOffscreen: Object.freeze({
        concurrency: 'observation', timeoutClass: 'standard', retryable: false, requiresDatabase: false, preemptsMaintenance: false, allowWorkerRestart: false,
    }),
    deleteDictionaryOffscreen: maintenancePolicy,
    replaceDictionaryTitleOffscreen: maintenancePolicy,
    getDictionaryCountsOffscreen: standardReadPolicy,
    getDictionaryTermProbeOffscreen: standardReadPolicy,
    findTermsBulkOffscreen: Object.freeze({
        concurrency: 'exclusive', timeoutClass: 'maintenance', retryable: false, requiresDatabase: true, rejectDuringImport: true,
    }),
    // Cache warming only reads persistent state and uses the same coalesced
    // cache loaders as visible lookups. Let interactive reads run alongside it
    // so a best-effort post-import warm cannot become a first-hover barrier.
    warmTermLookupCachesOffscreen: Object.freeze({...cooperativeMaintenanceReadPolicy, preemptsMaintenance: false}),
    debugDictionaryStorageStateOffscreen: Object.freeze({...maintenancePolicy, preemptsMaintenance: false}),
    debugDictionaryLookupStateOffscreen: Object.freeze({...maintenancePolicy, preemptsMaintenance: false}),
    databasePurgeOffscreen: maintenancePolicy,
    databaseRefreshOffscreen: maintenancePolicy,
    // Media reads release their SQLite cursor before awaiting OPFS. Allow them
    // alongside warmup so a popup's stylesheet or image lookup can proceed.
    databaseGetMediaOffscreen: concurrentStandardReadPolicy,
    findKanjiOffscreen: interactiveLookupPolicy,
    findTermsOffscreen: interactiveLookupPolicy,
    findTermsStructuredOffscreen: interactiveLookupPolicy,
    getTermFrequenciesOffscreen: interactiveLookupPolicy,
    // Pending tag loads only hold detached cache maps, and frequency cache
    // fills check the identity of their pending promise before publishing.
    // A cache clear need not block lookups while background warming finishes.
    clearDatabaseCachesOffscreen: Object.freeze({
        concurrency: 'lookup', timeoutClass: 'standard', retryable: false, requiresDatabase: false, rejectDuringImport: true,
    }),
    cancelDictionaryImportOffscreen: Object.freeze({
        concurrency: 'cancellation', timeoutClass: 'standard', retryable: false, requiresDatabase: false,
    }),
    importDictionaryOffscreen: Object.freeze({
        concurrency: 'streamed-import', timeoutClass: 'streamed-import', retryable: false, requiresDatabase: true,
    }),
    connectToDatabaseWorker: standardReadPolicy,
    // Binds only the worker's direct lookup MessagePort listener; each message
    // arriving on that port is still dispatched through _onMessage with full
    // lookup, import, exclusive, and suspension policies.
    connectDirectLookupPort: Object.freeze({
        concurrency: 'observation', timeoutClass: 'standard', retryable: false, requiresDatabase: false, preemptsMaintenance: false,
    }),
});

export const dictionaryRuntimeActionNames = Object.freeze(Object.keys(dictionaryRuntimeActionPolicies));

const unknownActionPolicy = Object.freeze({
    concurrency: /** @type {const} */ ('exclusive'),
    timeoutClass: /** @type {const} */ ('standard'),
    retryable: false,
    requiresDatabase: false,
    rejectDuringImport: true,
});

/**
 * Unknown actions remain exclusive so the worker can return its normal structured error.
 * @param {string} action
 * @returns {Readonly<DictionaryRuntimeActionPolicy>}
 */
export function getDictionaryRuntimeActionPolicy(action) {
    return Object.hasOwn(dictionaryRuntimeActionPolicies, action) ? dictionaryRuntimeActionPolicies[action] : unknownActionPolicy;
}

/**
 * @param {string} action
 * @returns {boolean}
 */
export function hasDictionaryRuntimeActionPolicy(action) {
    return Object.hasOwn(dictionaryRuntimeActionPolicies, action);
}
