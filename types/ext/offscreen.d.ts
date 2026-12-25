/*
 * Copyright (C) 2023-2025  Yomitan Authors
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

import type * as Api from './api';
import type * as Dictionary from './dictionary';
import type * as DictionaryDatabase from './dictionary-database';
import type * as DictionaryImporter from './dictionary-importer';
import type * as Environment from './environment';
import type * as Translation from './translation';
import type * as Translator from './translator';
import type {
    ApiMap as BaseApiMap,
    ApiMapInit as BaseApiMapInit,
    ApiHandler as BaseApiHandler,
    ApiParams as BaseApiParams,
    ApiReturn as BaseApiReturn,
    ApiNames as BaseApiNames,
} from './api-map';

export type TermContentOptimizationState = {
    sessionId: string;
    revision: number;
    ready: boolean;
    ownerIds: string[];
};

type ApiSurface = {
    databasePrepareOffscreen: {
        params: void;
        return: void;
    };
    setTermContentOptimizationHoldOffscreen: {
        params: void;
        return: void;
    };
    databaseRefreshOffscreen: {
        params: void;
        return: void;
    };
    getDatabaseRuntimeStateOffscreen: {
        params: void;
        return: {
            isPrepared: boolean;
            usesFallbackStorage: boolean;
            openStorageDiagnostics: unknown;
        };
    };
    databaseSetSuspendedOffscreen: {
        params: {
            suspended: boolean;
        };
        return: void;
    };
    getDictionaryInfoOffscreen: {
        params: void;
        return: DictionaryImporter.Summary[];
    };
    getDictionaryMaintenanceStatusOffscreen: {
        params: Api.ApiParams<'getDictionaryMaintenanceStatus'> & {
            optimizationSessionId: string;
            optimizationRevision: number;
        };
        return: Omit<Api.DictionaryMaintenanceStatus, 'backendPending'>;
    };
    deleteDictionaryOffscreen: {
        params: {
            dictionaryTitle: string;
            expectedGenerationId?: string;
        };
        return: void;
    };
    replaceDictionaryTitleOffscreen: {
        params: {
            fromDictionaryTitle: string;
            toDictionaryTitle: string;
            summaryOverride: DictionaryImporter.Summary | null;
            replacedDictionaryTitle: string | null;
            expectedGenerationId?: string;
        };
        return: void;
    };
    getDictionaryCountsOffscreen: {
        params: {
            dictionaryNames: string[];
            getTotal: boolean;
        };
        return: DictionaryDatabase.DictionaryCounts;
    };
    getDictionaryTermProbeOffscreen: {
        params: {
            dictionaryTitle: string;
        };
        return: DictionaryDatabase.DictionaryTermProbe | null;
    };
    findTermsBulkOffscreen: {
        params: {
            termList: string[];
            dictionaryNames: string[];
            matchType: DictionaryDatabase.MatchType;
        };
        return: DictionaryDatabase.TermEntry[];
    };
    warmTermLookupCachesOffscreen: {
        params: {
            dictionaryNames: string[];
        };
        return: void;
    };
    debugDictionaryStorageStateOffscreen: {
        params: void;
        return: {
            dictionaryRows: Array<{
                id: number;
                titleColumn: string;
                versionColumn: number;
                summaryJsonLength: number;
                summaryParseOk: boolean;
                summaryTitle: string | null;
                summaryImportSuccess: boolean | null;
            }>;
            lastReplaceDictionaryTitleDebug?: unknown;
            startupCleanupIncompleteImportsSummary?: unknown;
            startupCleanupMissingTermRecordShardsSummary?: unknown;
            termRecordShardFileNames?: string[];
        };
    };
    debugDictionaryLookupStateOffscreen: {
        params: {
            text: string;
            dictionaryNames: string[];
        };
        return: unknown;
    };
    databasePurgeOffscreen: {
        params: void;
        return: boolean;
    };
    databaseGetMediaOffscreen: {
        params: {
            targets: DictionaryDatabase.MediaRequest[];
        };
        return: DictionaryDatabase.Media<string>[];
    };
    findKanjiOffscreen: {
        params: {
            text: string;
            options: FindKanjiOptionsOffscreen;
        };
        return: Dictionary.KanjiDictionaryEntry[];
    };
    findTermsOffscreen: {
        params: {
            mode: Translator.FindTermsMode;
            text: string;
            options: FindTermsOptionsOffscreen;
        };
        return: Translator.FindTermsResult;
    };
    getTermFrequenciesOffscreen: {
        params: {
            termReadingList: Translator.TermReadingList;
            dictionaries: string[];
        };
        return: Translator.TermFrequencySimple[];
    };
    clearDatabaseCachesOffscreen: {
        params: void;
        return: void;
    };
    cancelDictionaryImportOffscreen: {
        params: {operationId?: string, lookupOnly?: boolean, workerGeneration?: string};
        return: ImportOperationStatus | void;
    };
    clipboardSetBrowserOffscreen: {
        params: {
            value: Environment.Browser | null;
        };
        return: void;
    };
    clipboardGetTextOffscreen: {
        params: {
            useRichText: boolean;
        };
        return: string;
    };
    clipboardGetImageOffscreen: {
        params: void;
        return: string | null;
    };
    createAndRegisterPortOffscreen: {
        params: void;
        return: void;
    };
    sanitizeCSSOffscreen: {
        params: {
            css: string;
        };
        return: string;
    };
};

export type ApiMessage<TName extends ApiNames> = {optimizationState?: TermContentOptimizationState} & (
    ApiParams<TName> extends void ?
        {action: TName, params?: never} :
        {action: TName, params: ApiParams<TName>}
);

export type ApiNames = BaseApiNames<ApiSurface>;

export type FindKanjiOptionsOffscreen = Omit<Translation.FindKanjiOptions, 'enabledDictionaryMap'> & {
    enabledDictionaryMap: [
        key: string,
        options: Translation.FindKanjiDictionary,
    ][];
};

export type FindTermsOptionsOffscreen = Omit<Translation.FindTermsOptions, 'enabledDictionaryMap' | 'excludeDictionaryDefinitions' | 'textReplacements'> & {
    enabledDictionaryMap: [
        key: string,
        options: Translation.FindTermDictionary,
    ][];
    excludeDictionaryDefinitions: string[] | null;
    textReplacements: (FindTermsTextReplacementOffscreen[] | null)[];
};

export type FindTermsTextReplacementOffscreen = Omit<Translation.FindTermsTextReplacement, 'pattern'> & {
    pattern: {
        source: string;
        flags: string;
    };
};

export type ApiMap = BaseApiMap<ApiSurface>;

export type ApiMapInit = BaseApiMapInit<ApiSurface>;

export type ApiHandler<TName extends ApiNames> = BaseApiHandler<ApiSurface[TName]>;

export type ApiParams<TName extends ApiNames> = BaseApiParams<ApiSurface[TName]>;

export type ApiReturn<TName extends ApiNames> = BaseApiReturn<ApiSurface[TName]>;

export type ApiMessageAny = {[name in ApiNames]: ApiMessage<name>}[ApiNames];

// MessageChannel API

type McApiSurface = {
    connectToDatabaseWorker: {
        params: void;
        return: void;
    };
    connectDirectLookupPort: {
        params: void;
        return: void;
    };
    importDictionaryOffscreen: {
        params: {
            archiveContent: Blob;
            details: DictionaryImporter.ImportDetails;
            operationId: string;
        };
        return: void;
    };
    findTermsStructuredOffscreen: {
        params: {
            mode: Translator.FindTermsMode;
            text: string;
            options: Translation.FindTermsOptions;
            responseLimit?: number;
        };
        return: Translator.FindTermsResult;
    };
    dummy: {
        params: void;
        return: void;
    };
};

/**
 * IDs are timestamp-prefixed unique tokens, admitted within ten minutes of issue.
 * Lookup does not replay import; missing volatile receipts reconcile only exact
 * published summary metadata. Unconfirmed restart/rollback outcomes stay unknown.
 */
export type ImportOperationStatus = {
    operationId: string;
    workerGeneration: string;
    state: 'unknown' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
    published?: boolean;
    outcome?: DictionaryImporter.ImportOutcome;
    result?: unknown;
    error?: import('core').SerializedError;
};

type McApiExtraArgs = [ports: readonly MessagePort[]];

export type McApiMessage<TName extends McApiNames> = {optimizationState?: TermContentOptimizationState} & (
    McApiParams<TName> extends void ?
        {action: TName, params?: never} :
        {action: TName, params: McApiParams<TName>}
);

export type McApiNames = BaseApiNames<McApiSurface>;

export type McApiMap = BaseApiMap<McApiSurface, McApiExtraArgs>;

export type McApiMapInit = BaseApiMapInit<McApiSurface, McApiExtraArgs>;

export type McApiHandler<TName extends McApiNames> = BaseApiHandler<McApiSurface[TName], McApiExtraArgs>;

export type McApiParams<TName extends McApiNames> = BaseApiParams<McApiSurface[TName]>;

export type McApiReturn<TName extends McApiNames> = BaseApiReturn<McApiSurface[TName]>;

export type McApiMessageAny = {[name in McApiNames]: McApiMessage<name>}[McApiNames];

export type McApiRequest = McApiMessageAny & {id: number};
