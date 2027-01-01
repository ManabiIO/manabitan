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

import type * as ZipJS from '@zip.js/zip.js';
import type * as Ajv from 'ajv';
import type * as DictionaryData from './dictionary-data';
import type * as DictionaryDatabase from './dictionary-database';
import type * as StructuredContent from './structured-content';

export type OnProgressCallback = (data: ProgressData) => void;

export type ImportStep = {label: string, callback?: () => void};

export type ImportSteps = ImportStep[];

export type ProgressData = {
    index: number;
    count: number;
    nextStep?: boolean;
};

export type ImportResult = {
    result: Summary | null;
    errors: Error[];
    fallbackDatabaseContentBase64?: string | null;
    debug?: ImportDebug;
    outcome?: ImportOutcome;
};

export type ImportOutcome = {
    status: 'published' | 'aborted' | 'unknown';
    generationId?: string;
    warnings?: string[];
};

export type ImportDebug = {
    phaseTimings: ImportPhaseTiming[];
};

export type ImportPhaseTiming = {
    phase: string;
    elapsedMs: number;
    details?: Record<string, unknown>;
};

/** Internal implementation controls; qualified defaults are documented per field. */
export type ImportExperiments = {
    /** Qualified automatic middle-CPU policy: true. Explicit false retains two workers for diagnostics. */
    experimentalParserWorkers3?: boolean;
    experimentalGenericSpanCompression?: boolean;
    /** Default off: persist repeated term-content references using per-chunk u16 keys. */
    experimentalReferenceTableFields?: boolean;
    /** Default true: bounded complete-group dedup (at most 2 MiB / 2% extra raw bytes). Explicit false retains exact global dedup. */
    experimentalGroupLocalContentDedup?: boolean;
    experimentalSkipFusedParse?: boolean;
    /** Qualified production default: true. Explicit false retains the allocation oracle. */
    experimentalLookupScratchReuse?: boolean;
    /** Qualified production default: true. Explicit false retains portable large-group lookup construction. */
    experimentalNativeSegmentedLookup?: boolean;
    experimentalDirectLookupArena?: boolean;
    experimentalSinglePassLookupCompaction?: boolean;
    experimentalTermBankSpans?: boolean;
    experimentalNativeEscapedKeys?: boolean;
    experimentalValidatedGlossaryReuse?: boolean;
    experimentalFusedSingleBank?: boolean;
    experimentalGlobalExactContentReuse?: boolean;
    experimentalFastGlossaryNormalization?: boolean;
};

export type ImportDetails = ImportExperiments & {
    /** Internal request identity; persisted only with successful publication. */
    operationId?: string;
    prefixWildcardsSupported?: boolean;
    yomitanVersion?: string;
    existingDatabaseContentBase64?: string;
    useImportSession?: boolean;
    finalizeImportSession?: boolean;
    dictionaryTitleOverride?: string;
    replacementDictionaryTitle?: string;
    mdxUpdate?: MdxUpdate;
    expectedGenerationId?: string;
    forceMemoryOnly?: boolean;
    skipImageMetadata?: boolean;
    mediaResolutionConcurrency?: number;
    debugImportLogging?: boolean;
    enableTermEntryContentDedup?: boolean | null;
    termContentStorageMode?: 'baseline' | 'raw-bytes';
    expectedTermContentImportBytes?: number;
    preserveCompressedMedia?: boolean;
    skipMediaImport?: boolean;
    zipMaxWorkers?: number | null;
    zipChunkSize?: number | null;
    zipUseWebWorkers?: boolean | null;
    artifactFixedPackMinTotalRows?: number | null;
    wasmPreallocateChunkRows?: boolean;
    termContentBlockTargetBytes?: number | null;
    updateSessionToken?: string | null;
};

export type DictionaryAutoUpdateSchedule = 'manual' | 'hourly' | 'daily' | 'weekly';

export type DictionaryAutoUpdateInfo = {
    schedule: DictionaryAutoUpdateSchedule;
    lastUpdatedAt: number | null;
    nextUpdateAt: number | null;
};

export type DictionaryStorageHealth = 'available' | 'repairPending' | 'repairing' | 'temporarilyUnavailable' | 'reimportRequired';

export type GenerationMediaV2Descriptor = {
    version: 2;
    prefix: string;
    suffix: string;
    firstId: number;
    slotCount: number;
    count: number;
    dataBytes: number;
};

export type GenerationMediaV3Descriptor = {
    version: 3;
    slotCount: number;
    count: number;
    indexBytes: number;
    dataBytes: number;
};

export type GenerationMediaV4Descriptor = {
    version: 4;
    prefix: string;
    suffix: string;
    firstId: number;
    slotCount: number;
    count: number;
    dataBytes: number;
};

export type GenerationMediaV5Descriptor = {
    version: 5;
    prefix: string;
    suffix: string;
    firstId: number;
    slotCount: number;
    count: number;
    dataBytes: number;
};

export type GenerationMediaDescriptor = GenerationMediaV2Descriptor | GenerationMediaV3Descriptor | GenerationMediaV4Descriptor | GenerationMediaV5Descriptor;

export type GenerationMediaGeometry =
    | Omit<GenerationMediaV2Descriptor, 'dataBytes'>
    | Omit<GenerationMediaV3Descriptor, 'dataBytes'>
    | Omit<GenerationMediaV4Descriptor, 'dataBytes'>
    | Omit<GenerationMediaV5Descriptor, 'dataBytes'>;

export type Summary = {
    title: string;
    termRecordStorageName?: string;
    storageGenerationId?: string;
    generationMedia?: GenerationMediaDescriptor;
    storageImportOperationId?: string;
    sourceTitle?: string | null;
    replacedDictionaryTitle?: string | null;
    previousStylesDigest?: string;
    transientUpdateStage?: string | null;
    updateSessionToken?: string | null;
    revision: string;
    sequenced: boolean;
    minimumYomitanVersion?: string;
    version: number;
    importDate: number;
    prefixWildcardsSupported: boolean;
    counts?: SummaryCounts;
    styles: string;
    isUpdatable?: boolean;
    indexUrl?: string;
    downloadUrl?: string;
    author?: string;
    url?: string;
    description?: string;
    attribution?: string;
    sourceLanguage?: string;
    targetLanguage?: string;
    frequencyMode?: DictionaryData.FrequencyMode;
    importSuccess?: boolean;
    storageHealth?: DictionaryStorageHealth;
    storageHealthReason?: string | null;
    autoUpdate?: DictionaryAutoUpdateInfo;
    metadataOverrides?: SummaryMetadataOverrides;
};

export type SummaryMetadataOverrides = {
    title?: string;
    url?: string | null;
    description?: string | null;
};

export type SummaryDetails = {
    prefixWildcardsSupported: boolean;
    counts: SummaryCounts;
    styles: string;
    yomitanVersion: string;
    importSuccess: boolean;
};

export type SummaryCounts = {
    terms: SummaryItemCount;
    termMeta: SummaryMetaCount;
    kanji: SummaryItemCount;
    kanjiMeta: SummaryMetaCount;
    tagMeta: SummaryItemCount;
    media: SummaryItemCount;
};

export type SummaryItemCount = {
    total: number;
};

export type SummaryMetaCount = {
    [total: string]: number;
    [key: string]: number;
};

export type ImportRequirement = (
    ImageImportRequirement |
    StructuredContentImageImportRequirement |
    ImageReferenceImportRequirement
);

export type ImageImportRequirement = {
    type: 'image';
    target: DictionaryData.TermGlossaryImage;
    source: DictionaryData.TermGlossaryImage;
    entry: DictionaryDatabase.DatabaseTermEntry;
};

export type StructuredContentImageImportRequirement = {
    type: 'structured-content-image';
    target: StructuredContent.ImageElement;
    source: StructuredContent.ImageElement;
    entry: DictionaryDatabase.DatabaseTermEntry;
};

export type MediaImportDiagnosticKeys = {
    bytes: Uint8Array;
    spans: Uint32Array;
    decodedKeys: Map<number, string> | null;
};

export type MediaImportEntry = Pick<DictionaryDatabase.DatabaseTermEntry, 'dictionary' | 'expression' | 'reading'> | {
    dictionary: string;
    diagnosticKeys: MediaImportDiagnosticKeys;
    diagnosticIndex: number;
};

export type ImageReferenceImportRequirement = {
    type: 'image-reference';
    source: {path: string};
    entry: MediaImportEntry;
};

export type DeferredMediaImportRequirement = MediaImportEntry & {
    type: ImportRequirement['type'];
    source: {path: string};
};

export type ImportRequirementContext = {
    fileMap: ArchiveFileMap;
    media: Map<string, DictionaryDatabase.MediaDataArrayBufferContent>;
    rawMediaBytesByPath?: Map<string, Uint8Array>;
};

export type MemoryImportFile = {
    filename: string;
    bytes: Uint8Array;
};

export type ImportFileEntry = ZipJS.Entry | MemoryImportFile;

export type MdxInputFile = {
    name: string;
    bytes: Uint8Array;
};

export type MdxUpdate = {
    revision: string;
    indexUrl: string;
    downloadUrl: string;
};

export type MdxImportOptions = {
    update?: MdxUpdate;
    titleOverride?: string;
    descriptionOverride?: string;
    revision?: string;
    enableAudio?: boolean;
    includeAssets?: boolean;
    termBankSize?: number;
};

export type MdxImportSource = {
    mdxFileName: string;
    mdxBytes: Uint8Array;
    mddFiles: MdxInputFile[];
    options?: MdxImportOptions;
};

export type ArchiveFileMap = Map<string, ImportFileEntry> | import('../../ext/js/dictionary/dense-zip-file-map.js').DenseZipFileMap;

/**
 * An array of tuples of a file type inside a dictionary and its corresponding regular expression.
 */
export type QueryDetails = [fileType: string, fileNameFormat: RegExp][];

/**
 * A map of file types inside a dictionary and its matching entries.
 */
export type QueryResult = Map<string, ImportFileEntry[]>;

export type CompiledSchemaNameArray = [
    termBank: CompiledSchemaName,
    termMetaBank: CompiledSchemaName,
    kanjiBank: CompiledSchemaName,
    kanjiMetaBank: CompiledSchemaName,
    tagBank: CompiledSchemaName,
];

export type CompiledSchemaValidators = {
    dictionaryIndex: Ajv.ValidateFunction<unknown>;
    dictionaryTermBankV1: Ajv.ValidateFunction<unknown>;
    dictionaryTermBankV3: Ajv.ValidateFunction<unknown>;
    dictionaryTermMetaBankV3: Ajv.ValidateFunction<unknown>;
    dictionaryKanjiBankV1: Ajv.ValidateFunction<unknown>;
    dictionaryKanjiBankV3: Ajv.ValidateFunction<unknown>;
    dictionaryKanjiMetaBankV3: Ajv.ValidateFunction<unknown>;
    dictionaryTagBankV3: Ajv.ValidateFunction<unknown>;
};

export type CompiledSchemaName = keyof CompiledSchemaValidators;
