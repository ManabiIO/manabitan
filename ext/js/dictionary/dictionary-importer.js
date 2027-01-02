/*
 * Copyright (C) 2023-2025  Yomitan Authors
 * Copyright (C) 2020-2022  Yomichan Authors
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
//# allFunctionsCalledOnLoad

import {MIN_EXACT_LOOKUP_SOURCE_BYTES} from './term-lookup-route.js';
import {
    BlobReader as BlobReader0,
    BlobWriter as BlobWriter0,
    TextWriter as TextWriter0,
    Uint8ArrayReader as Uint8ArrayReader0,
    Uint8ArrayWriter as Uint8ArrayWriter0,
    ZipReader as ZipReader0,
    configure,
} from '../../lib/zip.js';
import {parseJson} from '../core/json.js';
import {parseTransientUpdateTitleInfo} from '../data/dictionary-replacement.js';
import {safePerformance} from '../core/safe-performance.js';
import {toError} from '../core/to-error.js';
import {joinPromises, stringReverse} from '../core/utilities.js';
import {getAudioMediaTypeFromFileName, getFileExtensionFromImageMediaType, getFontMediaTypeFromFileName, getImageMediaTypeFromFileName, getVideoMediaTypeFromFileName} from '../media/media-util.js';
import {
    decodeRawTermContentBinary,
    decodeRawTermContentTokenBinary,
    decodeRawTermContentTokenGlossaryJson,
    decodeRawTermContentTokenHeader,
    encodeRawTermContentBinary,
    RAW_TERM_CONTENT_DICT_NAME,
    RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME,
    RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME,
    RAW_TERM_CONTENT_TOKEN_DICT_NAME,
    isExpressionDependentTokenGlossary,
    isRawTermContentSharedGlossaryBinary,
    isRawTermContentTokenBinary,
    isValidRawTermContentSharedGlossaryBinary,
    rebaseRawTermContentSharedGlossaryBinary,
} from './raw-term-content.js';
import {
    initializeTermContentZstd,
    logTermContentZstdError,
} from './zstd-term-content.js';
import {decompress as zstdDecompress} from '../../lib/zstd-wasm.js';
import {isBelowMinimumVersion, isDictionaryUpdateUrl} from './dictionary-data-util.js';
import {
    cancelPrestartedParallelTermBankRun,
    canUseParallelTermBankParser,
    consumeLastParallelParserSkipReason,
    consumeLastTermBankWasmParseProfile,
    compileTermBankWasmModule,
    disposeParallelTermBankParser,
    flushPrestartedParallelTermBankDispatch,
    getCompiledTermBankWasmModule,
    inflateCompressedZipMediaBatchWasm,
    parseTermBankWithWasmChunks,
    parseTermBankWithWasmColumnChunks,
    parseTermBankWithWasmColumnChunksOverlapped,
    parseTermBankWithWasmColumnChunksParallel,
    parseTermBankWithWasmColumnChunksParallelCompressedLazy,
    parseTermBankWithWasmColumnChunksParallelDeferred,
    parseTermBankWithWasmColumnChunksParallelLazy,
    prestartParallelTermBankCompressedLazy,
    prewarmParallelTermBankParser,
    registerFinalParallelTermBankSourceRun,
    TermBankWasmResourceError,
} from './term-bank-wasm-parser.js';
import {hashPairToHex, hashTermEntryContentBytesPair} from './term-entry-content-hash.js';
import {addTermImportMetrics, copyTermImportMetrics, createTermImportMetrics} from './term-import-metrics.js';
import {createTermRecordPreinternedPlanBuilder} from './term-record-preinterned-plan.js';
import {DictionaryImportSession} from './dictionary-import-session.js';
import {DictionaryZipReadScope} from './dictionary-zip-read-scope.js';
import {DictionarySourceIntegrityError} from './dictionary-source-integrity-error.js';
import {RAW_ZIP_BATCH_MAX_FILES, RawZipPayloadReader, TermBankSourcePipeline} from './term-bank-source-pipeline.js';
import {readDenseZipFileMap} from './dense-zip-directory.js';
import {copyMediaDiagnosticKeys} from './dictionary-media-diagnostics.js';
// eslint-disable-next-line @stylistic/semi
import {DenseZipFileMap} from './dense-zip-file-map.js'
import {snapshotTermBankExperiments} from './term-bank-experiments.js';
import {MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT, MIN_SOURCE_ZIP_IMAGE_COUNT, preparePackedSourceZipMedia} from './source-zip-media-pack.js';
import {createGenerationMediaIndex, createIncrementalGenerationMediaRestrictor, restrictGenerationMediaIndex} from './dictionary-generation-media-store.js';
import {startSmallSourceZipMediaWorker, startSourceZipMediaPreparation} from './source-zip-media-preparation.js';
import {tryCollectStrictGlossaryImagePaths} from './dictionary-image-references.js';

const BlobReader = /** @type {typeof import('@zip.js/zip.js').BlobReader} */ (/** @type {unknown} */ (BlobReader0));
const BlobWriter = /** @type {typeof import('@zip.js/zip.js').BlobWriter} */ (/** @type {unknown} */ (BlobWriter0));
const TextWriter = /** @type {typeof import('@zip.js/zip.js').TextWriter} */ (/** @type {unknown} */ (TextWriter0));
const Uint8ArrayReader = /** @type {typeof import('@zip.js/zip.js').Uint8ArrayReader} */ (/** @type {unknown} */ (Uint8ArrayReader0));
const Uint8ArrayWriter = /** @type {typeof import('@zip.js/zip.js').Uint8ArrayWriter} */ (/** @type {unknown} */ (Uint8ArrayWriter0));
const ZipReader = /** @type {typeof import('@zip.js/zip.js').ZipReader} */ (/** @type {unknown} */ (ZipReader0));

const INDEX_FILE_NAME = 'index.json';
const INLINE_TEXT_ENTRY_MAX_BYTES = 64 * 1024;
const SUPPORTED_INDEX_VERSIONS = new Set([1, 3]);
const JSON_QUOTED_STRING_CACHE_MAX_ENTRIES = 8192;
const TERM_BANK_WASM_ROW_CHUNK_SIZE = 12000;
const TERM_BANK_WASM_INITIAL_CONTENT_BYTES_PER_ROW = 48;
const TERM_ARTIFACT_ROW_CHUNK_SIZE = 75000;
const NO_MEDIA_FAST_PATH_TERM_BANK_WASM_ROW_CHUNK_SIZE = 8192;
const MIN_NATIVE_IMAGE_PROJECTION_SOURCE_BYTES = 1024 * 1024 * 1024;

/**
 * Native single-image projection is admitted only for large ordinary source imports.
 * Unknown or malformed source totals preserve the JavaScript collector path.
 * @param {number|null} rawTermBankSourceBytes
 * @returns {boolean}
 */
export function isNativeImageProjectionSourceSizeEligible(rawTermBankSourceBytes) {
    return (
        typeof rawTermBankSourceBytes === 'number' &&
        Number.isSafeInteger(rawTermBankSourceBytes) &&
        rawTermBankSourceBytes >= MIN_NATIVE_IMAGE_PROJECTION_SOURCE_BYTES
    );
}

const ADAPTIVE_TERM_BANK_WASM_ROW_CHUNK_SIZE_THRESHOLD_BYTES = 8 * 1024 * 1024;
const ADAPTIVE_TERM_BANK_WASM_ROW_CHUNK_SIZE_UPPER_BOUND_BYTES = 128 * 1024 * 1024;
const SOURCE_TERM_BANK_BATCH_WASM_ROW_CHUNK_SIZE = 262_144;
const DEFAULT_ZIP_MAX_WORKERS = (() => {
    const hardwareConcurrency = globalThis.navigator?.hardwareConcurrency;
    return typeof hardwareConcurrency === 'number' && Number.isFinite(hardwareConcurrency) ?
        Math.max(1, Math.min(32, Math.trunc(hardwareConcurrency))) :
        2;
})();
const LARGE_ARCHIVE_ZIP_MAX_WORKERS = 2;
const LARGE_ARCHIVE_ZIP_MAX_WORKERS_THRESHOLD_BYTES = 128 * 1024 * 1024;
const IMPORT_DATA_PROGRESS_MIN_INTERVAL_MS = 100;
const REVERSE_STRING_CACHE_MAX_ENTRIES = 4096;
const TERM_BANK_ARTIFACT_MAGIC_V1 = 'MBTB0001';
const TERM_BANK_ARTIFACT_MAGIC_V2 = 'MBTB0002';
const TERM_BANK_ARTIFACT_MAGIC_V3 = 'MBTB0003';
const TERM_BANK_ARTIFACT_MAGIC_V4 = 'MBTB0004';
const TERM_BANK_ARTIFACT_MAGIC_V5 = 'MBTB0005';
const TERM_BANK_ARTIFACT_MAGIC_BYTES = TERM_BANK_ARTIFACT_MAGIC_V1.length;
const TERM_BANK_ARTIFACT_MANIFEST_FILE = 'manabitan-import-artifact.json';
const TERM_BANK_PACKED_ARTIFACT_FILE = 'manabitan-term-banks-packed.bin';
const TERM_BANK_PACKED_MEDIA_ARTIFACT_FILE = 'manabitan-media-packed.bin';
const TERM_BANK_SHARED_GLOSSARY_ARTIFACT_FILE = 'manabitan-term-glossary-shared.bin';
const ROOT_DICTIONARY_DATA_FILENAMES = new Set([
    INDEX_FILE_NAME,
    TERM_BANK_ARTIFACT_MANIFEST_FILE,
    TERM_BANK_PACKED_ARTIFACT_FILE,
    TERM_BANK_PACKED_MEDIA_ARTIFACT_FILE,
    TERM_BANK_SHARED_GLOSSARY_ARTIFACT_FILE,
]);
/** @type {import('dictionary-importer').QueryDetails} */
const ARCHIVE_BANK_QUERY_DETAILS = [
    ['termFiles', /^term_bank_(\d+)\.json$/],
    ['termArtifactFiles', /^term_bank_(\d+)\.mbtb$/],
    ['termMetaFiles', /^term_meta_bank_(\d+)\.json$/],
    ['kanjiFiles', /^kanji_bank_(\d+)\.json$/],
    ['kanjiMetaFiles', /^kanji_meta_bank_(\d+)\.json$/],
    ['tagFiles', /^tag_bank_(\d+)\.json$/],
];
const TERM_ARTIFACT_PRELOAD_CONCURRENCY = 4;
const ZIP_COMPRESSION_METHOD_STORE = 0;
const ZIP_COMPRESSION_METHOD_DEFLATE = 8;
const FREQUENCY_DATA_KEYS = ['value', 'displayValue'];
const TERM_FREQUENCY_DATA_KEYS = ['reading', 'frequency'];
const PITCH_DATA_KEYS = ['reading', 'pitches'];
const PITCH_ITEM_KEYS = ['position', 'nasal', 'devoice', 'tags'];
const IPA_DATA_KEYS = ['reading', 'transcriptions'];
const IPA_TRANSCRIPTION_KEYS = ['ipa', 'tags'];
/** @type {import('dictionary-data').TermGlossary[]} */
const EMPTY_TERM_GLOSSARY = [];
const EMPTY_MEDIA_ARRAY_BUFFER = new ArrayBuffer(0);
const EXTERNAL_DEFERRED_MEDIA_MIN_COUNT = 200;
/** @typedef {import('dictionary-importer').ImportFileEntry} ImportFileEntry */
/**
 * @typedef {{
 *   dictionary: string,
 *   rowCount: number,
 *   dictionaryTotalRows?: number,
 *   expressionBytesList: Uint8Array[],
 *   readingBytesList: Uint8Array[],
 *   readingEqualsExpressionList: boolean[]|Uint8Array,
 *   scoreList: number[]|Int32Array|Float64Array,
 *   sequenceList: (number|undefined)[]|Int32Array|Float64Array,
 *   contentBytesList: Uint8Array[],
 *   contentHash1List?: number[]|Uint32Array,
 *   contentHash2List?: number[]|Uint32Array,
 *   contentBytesBuffer?: Uint8Array,
 *   contentBytesBaseOffset?: number,
 *   contentRowStart?: number,
 *   contentDedupPlan?: {sourceRowCount?: number}|null,
 *   contentMetaList?: Uint32Array,
 *   contentMetaByUniqueIndex?: boolean,
 *   releaseBorrowedContent?: () => void,
 *   isCompleteCompressedSourceGroup?: boolean,
 *   contentDictNameList: ((string|null)[]|null),
 *   uniformContentDictName?: string|null,
 *   termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null,
 * }} DirectTermChunk
 */
const EMPTY_ARRAY_BUFFER = new ArrayBuffer(0);
// Archive filenames are fields; a leading U+FEFF is part of their identity.
const UTF8_ARCHIVE_FILENAME_DECODER = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
// A leading U+FEFF is data inside a term or asset path, not a document BOM.
const UTF8_FIELD_TEXT_DECODER = new TextDecoder('utf-8', {ignoreBOM: true});
Object.freeze(EMPTY_TERM_GLOSSARY);

/**
 * Compares non-negative decimal integers without converting them to Number.
 * Leading zeroes do not affect numeric ordering.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareDecimalIntegerStrings(a, b) {
    const aIndex = a.replace(/^0+/u, '') || '0';
    const bIndex = b.replace(/^0+/u, '') || '0';
    if (aIndex.length !== bIndex.length) { return aIndex.length - bIndex.length; }
    if (aIndex === bIndex) { return 0; }
    return aIndex < bIndex ? -1 : 1;
}

/**
 * Chromium rejects SharedArrayBuffer-backed views passed to TextDecoder.
 * Parser WASM memory may be shared, so copy only shared-backed views while
 * preserving the zero-copy path for normal archive and worker buffers.
 * @param {TextDecoder} decoder
 * @param {Uint8Array|undefined} bytes
 * @returns {string}
 */
function decodeUtf8Bytes(decoder, bytes) {
    // Shared WASM memory can exist even when its global constructor is hidden.
    return typeof bytes !== 'undefined' && !(bytes.buffer instanceof ArrayBuffer) ?
        decoder.decode(Uint8Array.from(bytes)) :
        decoder.decode(bytes);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isJsonObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isFiniteJsonNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isStringArray(value) {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * @param {Record<string, unknown>} value
 * @param {string[]} allowedKeys
 * @returns {boolean}
 */
function hasOnlyJsonKeys(value, allowedKeys) {
    for (const key in value) {
        if (Object.hasOwn(value, key) && !allowedKeys.includes(key)) { return false; }
    }
    return true;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isDictionaryIndexTagMeta(value) {
    if (!isJsonObject(value)) { return false; }
    for (const tag of Object.values(value)) {
        if (!isJsonObject(tag)) { return false; }
        if (!hasOnlyJsonKeys(tag, ['category', 'order', 'notes', 'score'])) { return false; }
        if (Object.hasOwn(tag, 'category') && typeof tag.category !== 'string') { return false; }
        if (Object.hasOwn(tag, 'order') && !isFiniteJsonNumber(tag.order)) { return false; }
        if (Object.hasOwn(tag, 'notes') && typeof tag.notes !== 'string') { return false; }
        if (Object.hasOwn(tag, 'score') && !isFiniteJsonNumber(tag.score)) { return false; }
    }
    return true;
}

/**
 * @param {unknown} value
 * @returns {value is import('dictionary-data').Index}
 */
function isDictionaryIndex(value) {
    if (!isJsonObject(value)) { return false; }
    if (
        typeof value.title !== 'string' ||
        value.title.length === 0 ||
        typeof value.revision !== 'string' ||
        value.revision.length === 0
    ) {
        return false;
    }
    const formatPresent = Object.hasOwn(value, 'format');
    const versionPresent = Object.hasOwn(value, 'version');
    if (!formatPresent && !versionPresent) { return false; }
    if (
        (formatPresent && (!Number.isInteger(value.format) || ![1, 2, 3].includes(/** @type {number} */ (value.format)))) ||
        (versionPresent && (!Number.isInteger(value.version) || ![1, 2, 3].includes(/** @type {number} */ (value.version))))
    ) {
        return false;
    }
    const optionalStrings = [
        'minimumYomitanVersion',
        'author',
        'indexUrl',
        'downloadUrl',
        'url',
        'description',
        'attribution',
    ];
    for (const key of optionalStrings) {
        if (Object.hasOwn(value, key) && typeof value[key] !== 'string') { return false; }
    }
    if (Object.hasOwn(value, 'sequenced') && typeof value.sequenced !== 'boolean') { return false; }
    if (Object.hasOwn(value, 'isUpdatable') && value.isUpdatable !== true) { return false; }
    if (
        Object.hasOwn(value, 'frequencyMode') &&
        value.frequencyMode !== 'occurrence-based' &&
        value.frequencyMode !== 'rank-based'
    ) {
        return false;
    }
    for (const key of ['sourceLanguage', 'targetLanguage']) {
        const language = value[key];
        if (Object.hasOwn(value, key) && (typeof language !== 'string' || !/^[a-z]{2,3}$/u.test(language))) {
            return false;
        }
    }
    if (Object.hasOwn(value, 'tagMeta') && !isDictionaryIndexTagMeta(value.tagMeta)) { return false; }
    return value.isUpdatable !== true || (
        typeof value.indexUrl === 'string' &&
        typeof value.downloadUrl === 'string'
    );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isFrequencyData(value) {
    if (typeof value === 'string' || isFiniteJsonNumber(value)) { return true; }
    if (!isJsonObject(value) || !hasOnlyJsonKeys(value, FREQUENCY_DATA_KEYS)) { return false; }
    return (
        Object.hasOwn(value, 'value') &&
        isFiniteJsonNumber(value.value) &&
        (!Object.hasOwn(value, 'displayValue') || typeof value.displayValue === 'string')
    );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isTermFrequencyData(value) {
    if (isFrequencyData(value)) { return true; }
    if (!isJsonObject(value) || !hasOnlyJsonKeys(value, TERM_FREQUENCY_DATA_KEYS)) { return false; }
    return (
        typeof value.reading === 'string' &&
        Object.hasOwn(value, 'frequency') &&
        isFrequencyData(value.frequency)
    );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonNegativeIntegerOrIntegerArray(value) {
    if (Number.isInteger(value) && /** @type {number} */ (value) >= 0) { return true; }
    return Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 0);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPitchPosition(value) {
    return (
        (Number.isInteger(value) && /** @type {number} */ (value) >= 0) ||
        (typeof value === 'string' && /^[HL]+$/u.test(value))
    );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPitchData(value) {
    if (!isJsonObject(value) || !hasOnlyJsonKeys(value, PITCH_DATA_KEYS)) { return false; }
    if (typeof value.reading !== 'string' || !Array.isArray(value.pitches)) { return false; }
    for (const pitch of value.pitches) {
        if (!isJsonObject(pitch) || !hasOnlyJsonKeys(pitch, PITCH_ITEM_KEYS)) { return false; }
        if (!Object.hasOwn(pitch, 'position') || !isPitchPosition(pitch.position)) { return false; }
        if (Object.hasOwn(pitch, 'nasal') && !isNonNegativeIntegerOrIntegerArray(pitch.nasal)) { return false; }
        if (Object.hasOwn(pitch, 'devoice') && !isNonNegativeIntegerOrIntegerArray(pitch.devoice)) { return false; }
        if (Object.hasOwn(pitch, 'tags') && !isStringArray(pitch.tags)) { return false; }
    }
    return true;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isIpaData(value) {
    if (!isJsonObject(value) || !hasOnlyJsonKeys(value, IPA_DATA_KEYS)) { return false; }
    if (typeof value.reading !== 'string' || !Array.isArray(value.transcriptions)) { return false; }
    for (const transcription of value.transcriptions) {
        if (!isJsonObject(transcription) || !hasOnlyJsonKeys(transcription, IPA_TRANSCRIPTION_KEYS)) { return false; }
        if (typeof transcription.ipa !== 'string') { return false; }
        if (Object.hasOwn(transcription, 'tags') && !isStringArray(transcription.tags)) { return false; }
    }
    return true;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isKanjiStats(value) {
    if (!isJsonObject(value)) { return false; }
    for (const key in value) {
        if (Object.hasOwn(value, key) && typeof value[key] !== 'string') { return false; }
    }
    return true;
}

/**
 * @param {unknown} entry
 * @param {number} length
 * @returns {entry is unknown[]}
 */
function isExactBankRow(entry, length) {
    return Array.isArray(entry) && entry.length === length;
}

/**
 * @template T
 * @param {number} length
 * @returns {T[]}
 */
function createSparseArray(length) {
    /** @type {T[]} */
    const result = [];
    result.length = length;
    return result;
}

/**
 * @param {Uint8Array} bytes
 * @returns {{start: number, end: number}|null}
 */
function getJsonArrayContentSpan(bytes) {
    let start = 0;
    let end = bytes.byteLength;
    while (start < end && isJsonWhitespace(bytes[start])) { ++start; }
    while (end > start && isJsonWhitespace(bytes[end - 1])) { --end; }
    if (start >= end || bytes[start] !== 0x5b || bytes[end - 1] !== 0x5d) {
        return null;
    }
    ++start;
    --end;
    while (start < end && isJsonWhitespace(bytes[start])) { ++start; }
    while (end > start && isJsonWhitespace(bytes[end - 1])) { --end; }
    return {start, end};
}

/**
 * @param {number} value
 * @returns {boolean}
 */
function isJsonWhitespace(value) {
    return value === 0x20 || value === 0x0a || value === 0x0d || value === 0x09;
}

/**
 * @returns {{
 *   internStringBytes: (bytes: Uint8Array) => number,
 *   buildPlan: (expressionIndexes: number[]|Uint32Array, readingIndexes: number[]|Uint32Array, count?: number) => import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan,
 * }}
 */
const createArtifactTermRecordPreinternedPlanBuilder = () => createTermRecordPreinternedPlanBuilder(TERM_ARTIFACT_ROW_CHUNK_SIZE * 2);

/**
 * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan} plan
 * @param {number} start
 * @param {number} count
 * @returns {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan}
 */
function sliceArtifactTermRecordPreinternedPlan(plan, start, count) {
    const end = start + count;
    return {
        stringLengths: plan.stringLengths,
        stringOffsets: plan.stringOffsets,
        stringHashes: plan.stringHashes,
        stringsBuffer: plan.stringsBuffer,
        expressionIndexes: plan.expressionIndexes.subarray(start, end),
        readingIndexes: plan.readingIndexes.subarray(start, end),
    };
}

/**
 * @param {import('@zip.js/zip.js').Entry} entry
 * @returns {?string}
 */
function getArchiveEntryUtf8Alias(entry) {
    const {rawFilename, filename} = entry;
    if (!(rawFilename instanceof Uint8Array) || rawFilename.byteLength === 0) {
        return null;
    }
    let decoded;
    try {
        decoded = UTF8_ARCHIVE_FILENAME_DECODER.decode(rawFilename);
    } catch {
        return null;
    }
    if (
        decoded.length === 0 ||
        decoded === filename ||
        decoded.includes('\u0000')
    ) {
        return null;
    }
    return decoded;
}

/**
 * Root dictionary data files have one import identity. Raw-name aliases exist
 * for legacy media references, not alternate bank numbers or data-file roles.
 * @param {string} filename
 * @returns {boolean}
 */
function isDictionaryArchiveDataFilename(filename) {
    return (
        ROOT_DICTIONARY_DATA_FILENAMES.has(filename) ||
        ARCHIVE_BANK_QUERY_DETAILS.some(([, pattern]) => pattern.test(filename))
    );
}

/**
 * @param {import('dictionary-database').DatabaseTermEntry[]} rows
 * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan} plan
 * @returns {void}
 */
function setTermRecordPreinternedPlan(rows, plan) {
    /** @type {{termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan}} */ (/** @type {unknown} */ (rows)).termRecordPreinternedPlan = plan;
}

/**
 * @param {string} value
 * @returns {string}
 */
function reverseUtf16PreserveSurrogates(value) {
    const ii = value.length;
    if (ii <= 1) {
        return value;
    }
    // Most dictionary terms are BMP-only; use a cheaper code-unit reversal when no surrogate code units are present.
    let hasSurrogates = false;
    for (let i = 0; i < ii; ++i) {
        if ((value.charCodeAt(i) & 0xf800) === 0xd800) {
            hasSurrogates = true;
            break;
        }
    }
    if (!hasSurrogates) {
        /** @type {string[]} */
        const parts = new Array(ii);
        for (let i = 0; i < ii; ++i) {
            parts[i] = value[ii - 1 - i];
        }
        return parts.join('');
    }
    /** @type {string[]} */
    const parts = [];
    parts.length = ii;
    let outIndex = 0;
    for (let i = ii - 1; i >= 0; --i) {
        const c = value.charCodeAt(i);
        if (
            c >= 0xdc00 && c <= 0xdfff &&
            i > 0
        ) {
            const prev = value.charCodeAt(i - 1);
            if (prev >= 0xd800 && prev <= 0xdbff) {
                parts[outIndex++] = value.slice(i - 1, i + 1);
                --i;
                continue;
            }
        }
        parts[outIndex++] = value[i];
    }
    parts.length = outIndex;
    return parts.join('');
}

/**
 * @param {{termEntryContentHash?: string, termEntryContentHash1?: number, termEntryContentHash2?: number, termEntryContentBytes?: Uint8Array}} entry
 * @returns {boolean}
 */
function hasPrecomputedTermEntryContent(entry) {
    return (
        (
            typeof entry.termEntryContentHash === 'string' &&
            entry.termEntryContentHash.length > 0
        ) ||
        (
            Number.isInteger(entry.termEntryContentHash1) &&
            Number.isInteger(entry.termEntryContentHash2)
        )
    ) && entry.termEntryContentBytes instanceof Uint8Array;
}

/**
 * @typedef {object} ParsedTermBankChunkRow
 * @property {string} expression
 * @property {string} reading
 * @property {Uint8Array} [expressionBytes]
 * @property {Uint8Array} [readingBytes]
 * @property {boolean} [readingEqualsExpression]
 * @property {string} definitionTags
 * @property {string} rules
 * @property {number} score
 * @property {string} glossaryJson
 * @property {Uint8Array} [glossaryJsonBytes]
 * @property {boolean} [glossaryMayContainMedia]
 * @property {number|null} sequence
 * @property {string} termTags
 * @property {string} [termEntryContentHash]
 * @property {number} [termEntryContentHash1]
 * @property {number} [termEntryContentHash2]
 * @property {Uint8Array} termEntryContentBytes
 */

/**
 * @param {Uint8Array} bytes
 * @param {number} aStart
 * @param {number} bStart
 * @param {number} length
 * @returns {boolean}
 */
function byteRangeEqual(bytes, aStart, bStart, length) {
    for (let i = 0; i < length; ++i) {
        if (bytes[aStart + i] !== bytes[bStart + i]) {
            return false;
        }
    }
    return true;
}

/** @type {Uint32Array|null} */
let inlineZipCrc32Table = null;

/**
 * @param {Uint8Array} bytes
 * @returns {number}
 */
function computeInlineZipCrc32(bytes) {
    let table = inlineZipCrc32Table;
    if (table === null) {
        table = new Uint32Array(256);
        for (let i = 0; i < 256; ++i) {
            let value = i;
            for (let bit = 0; bit < 8; ++bit) {
                value = (value & 1) !== 0 ? ((value >>> 1) ^ 0xedb88320) : (value >>> 1);
            }
            table[i] = value >>> 0;
        }
        inlineZipCrc32Table = table;
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; ++i) {
        crc = (crc >>> 8) ^ table[(crc ^ bytes[i]) & 0xff];
    }
    return (~crc) >>> 0;
}

/**
 * Inflates tiny dense-ZIP metadata entries (such as `index.json`) without
 * blocking `archive-and-index` on main-thread `term-bank-parser.wasm` init.
 * @param {import('./dense-zip-directory.js').DenseZipEntry} entry
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array|null>}
 */
async function tryDecodeSmallDenseZipEntry(entry, bytes) {
    if (entry.uncompressedSize > 64 * 1024) { return null; }
    /** @type {Uint8Array} */
    let output;
    if (entry.compressionMethod === 0) {
        output = bytes;
    } else if (entry.compressionMethod === 8 && typeof DecompressionStream === 'function') {
        try {
            const payloadBuffer = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ?
                bytes.buffer :
                new Uint8Array(bytes).buffer;
            const stream = new Blob([payloadBuffer]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
            output = new Uint8Array(await new Response(stream).arrayBuffer());
        } catch (_) {
            return null;
        }
    } else {
        return null;
    }
    if (output.byteLength !== entry.uncompressedSize || computeInlineZipCrc32(output) !== (entry.signature >>> 0)) {
        return null;
    }
    return output;
}

/**
 * Reuses one MessageChannel for the lifetime of an import. Calls are expected
 * to be sequential, but the queue keeps cleanup deterministic if that changes.
 * Yields are time-budgeted (16 ms) so fast chunk sinks avoid unnecessary
 * macrotask hops while keeping the worker event loop responsive.
 * @returns {{yield: () => Promise<void>, close: () => void}}
 */
function createEventLoopYielder() {
    const YIELD_INTERVAL_MS = 16;
    /** @type {MessageChannel|null} */
    let channel = null;
    /** @type {Array<{resolve: () => void, reject: (error: Error) => void}>} */
    const pending = [];
    let lastYieldAt = safePerformance.now();
    const close = () => {
        if (channel === null) { return; }
        try { channel.port1.close(); } catch (_) { /* NOP */ }
        try { channel.port2.close(); } catch (_) { /* NOP */ }
        channel = null;
        const error = new Error('Dictionary import event-loop yielder closed');
        for (const item of pending.splice(0)) { item.reject(error); }
    };
    return {
        yield: () => {
            const now = safePerformance.now();
            if (now - lastYieldAt < YIELD_INTERVAL_MS) {
                return Promise.resolve();
            }
            return new Promise((resolve, reject) => {
                if (channel === null) {
                    channel = new MessageChannel();
                    channel.port1.onmessage = () => {
                        lastYieldAt = safePerformance.now();
                        pending.shift()?.resolve();
                    };
                }
                const item = {resolve, reject};
                pending.push(item);
                try {
                    channel.port2.postMessage(null);
                } catch (error) {
                    const index = pending.indexOf(item);
                    if (index >= 0) { pending.splice(index, 1); }
                    close();
                    reject(toError(error));
                }
            });
        },
        close,
    };
}

/** @typedef {import('@zip.js/zip.js').ZipReader<import('@zip.js/zip.js').BlobReader|import('@zip.js/zip.js').Uint8ArrayReader>} DictionaryArchiveReader */

class DictionaryArchiveOwnership {
    constructor() {
        /** @type {DictionaryArchiveReader|null} */
        this._reader = null;
        /** @type {Promise<Error|null>|null} */
        this._closePromise = null;
        /** @type {boolean} */
        this._transferred = false;
    }

    /**
     * @param {DictionaryArchiveReader} reader
     * @throws {Error} If another reader is owned or ownership was transferred.
     */
    own(reader) {
        if (this._transferred) {
            throw new Error('Dictionary archive ownership was already transferred');
        }
        if (this._reader !== null && this._reader !== reader) {
            throw new Error('Dictionary archive ownership is already registered');
        }
        this._reader = reader;
    }

    /**
     * @param {DictionaryArchiveReader} reader
     * @throws {Error} If the reader is not currently owned.
     */
    transfer(reader) {
        if (this._reader !== reader || this._transferred) {
            throw new Error('Cannot transfer an unowned dictionary archive');
        }
        this._reader = null;
        this._transferred = true;
    }

    /** @returns {Promise<Error|null>} */
    closeIfOwned() {
        if (this._closePromise !== null) { return this._closePromise; }
        const reader = this._reader;
        this._reader = null;
        if (reader === null || this._transferred) {
            this._closePromise = Promise.resolve(null);
            return this._closePromise;
        }
        this._closePromise = (async () => {
            try {
                await reader.close();
                return null;
            } catch (error) {
                const closeError = toError(error);
                return new Error(`Failed to close dictionary archive: ${closeError.message}`, {cause: closeError});
            }
        })();
        return this._closePromise;
    }
}

export class DictionaryImporter {
    /**
     * @param {import('dictionary-importer-media-loader').GenericMediaLoader} mediaLoader
     * @param {import('dictionary-importer').OnProgressCallback} [onProgress]
     * @param {() => boolean} [isCancelled]
     */
    constructor(mediaLoader, onProgress, isCancelled) {
        /** @type {import('dictionary-importer-media-loader').GenericMediaLoader} */
        this._mediaLoader = mediaLoader;
        /** @type {import('dictionary-importer').OnProgressCallback} */
        this._onProgress = typeof onProgress === 'function' ? onProgress : () => {};
        /** @type {() => boolean} */
        this._isCancelled = typeof isCancelled === 'function' ? isCancelled : () => false;
        /** @type {boolean} */
        this._ignoreCancellation = false;
        /** @type {DictionaryZipReadScope|null} */
        this._directZipReads = null;
        /** @type {RawZipPayloadReader|null} */
        this._activeRawZipPayloadReader = null;
        /** @type {boolean} */
        this._mainThreadTermBankWasmActive = false;
        /** @type {boolean} */
        this._importInProgress = false;
        /** @type {import('dictionary-importer').ProgressData} */
        this._progressData = this._createProgressData();
        /** @type {number} */
        this._lastProgressTimestamp = 0;
        /** @type {number} */
        this._lastProgressIndex = Number.NaN;
        /** @type {number} */
        this._lastProgressCount = Number.NaN;
        /** @type {boolean} */
        this._skipImageMetadata = false;
        /** @type {boolean} */
        this._skipMediaImport = false;
        /** @type {number} */
        this._mediaResolutionConcurrency = 16;
        /** @type {Map<string, Promise<import('dictionary-database').MediaDataArrayBufferContent>>} */
        this._pendingImageMediaByPath = new Map();
        /** @type {Map<string, {mediaType: string, width: number, height: number}>} */
        this._imageMetadataByPath = new Map();
        /** @type {boolean} */
        this._debugImportLogging = false;
        /** @type {boolean} */
        this._zipUseWebWorkers = true;
        /** @type {TextEncoder} */
        this._textEncoder = new TextEncoder();
        /** @type {TextDecoder} */
        this._textDecoder = new TextDecoder();
        /** @type {Map<string, string>} */
        this._jsonQuotedStringCache = new Map();
        /** @type {number} */
        this._progressMinIntervalMs = 1000;
        /** @type {boolean} */
        this._adaptiveTermBulkAddBatchSize = true;
        /** @type {boolean} */
        this._glossaryMediaFastScan = false;
        /** @type {boolean} */
        this._lazyGlossaryDecodeForMedia = false;
        /** @type {boolean} */
        this._reuseExpressionReverseForReading = true;
        /** @type {boolean} */
        this._disableTermBankWasmFastPath = false;
        /** @type {boolean} */
        this._wasmCanonicalRowsFastPath = true;
        /** @type {boolean} */
        this._wasmPassThroughTermContent = true;
        /** @type {number} */
        this._termBankWasmRowChunkSize = TERM_BANK_WASM_ROW_CHUNK_SIZE;
        /** @type {number} */
        this._termBankWasmInitialContentBytesPerRow = TERM_BANK_WASM_INITIAL_CONTENT_BYTES_PER_ROW;
        /** @type {boolean} */
        this._adaptiveTermBankWasmRowChunkSize = false;
        /** @type {boolean} */
        this._adaptiveTermBankWasmRowChunkSizeTiered = false;
        /** @type {boolean} */
        this._streamTermArtifactChunks = true;
        /** @type {boolean} */
        this._wasmSkipUnusedTermContentEncoding = true;
        /** @type {boolean} */
        this._wasmReuseExpressionForReadingDecode = true;
        /** @type {boolean} */
        this._wasmPreallocateChunkRows = true;
        /** @type {boolean} */
        this._usePrecomputedContentForMediaRows = true;
        /** @type {boolean} */
        this._leanCanonicalTermEntryObjects = false;
        /** @type {boolean} */
        this._cacheReverseStrings = true;
        /** @type {number} */
        this._reverseStringCacheMaxEntries = REVERSE_STRING_CACHE_MAX_ENTRIES;
        /** @type {Map<string, string>} */
        this._reverseStringCache = new Map();
        /** @type {boolean} */
        this._fastPrefixReverse = true;
        /** @type {boolean} */
        this._prepareExactLookupRoute = false;
        /** @type {ReturnType<typeof snapshotTermBankExperiments>} */
        this._termBankExperiments = snapshotTermBankExperiments();
    }

    /**
     * @param {import('./dictionary-database.js').DictionaryDatabase} dictionaryDatabase
     * @param {ArrayBuffer|Blob|null} archiveContent
     * @param {import('dictionary-importer').ImportDetails} details
     * @returns {Promise<import('dictionary-importer').ImportResult>}
     * @throws {Error} If import setup throws before returning a structured import error.
     */
    async importDictionary(dictionaryDatabase, archiveContent, details) {
        // This instance owns mutable cancellation, progress, parser and read
        // state before the database acquires its separate bulk-import owner.
        if (this._importInProgress) { throw new Error('Dictionary importer already has an active import'); }
        const archiveOwnership = new DictionaryArchiveOwnership();
        const directZipReads = new DictionaryZipReadScope(() => { this._throwIfCancelled(); });
        this._importInProgress = true;
        this._directZipReads = directZipReads;
        try {
            let result;
            try {
                result = await this._importDictionary(dictionaryDatabase, archiveContent, details, archiveOwnership);
            } finally {
                this._activeRawZipPayloadReader?.stopPrefetch();
                await directZipReads.dispose();
                this._directZipReads = null;
                this._activeRawZipPayloadReader?.dispose();
                this._activeRawZipPayloadReader = null;
                this._mainThreadTermBankWasmActive = false;
            }
            result.outcome ??= {status: result.result === null ? 'aborted' : 'published'};
            const closeError = await archiveOwnership.closeIfOwned();
            if (closeError !== null) {
                if (result.outcome.status === 'published') {
                    (result.outcome.warnings ??= []).push(closeError.message);
                } else {
                    result.errors.push(closeError);
                }
            }
            return result;
        } catch (error) {
            const closeError = await archiveOwnership.closeIfOwned();
            if (closeError !== null) {
                throw new AggregateError(
                    [toError(error), closeError],
                    'Dictionary import setup and archive cleanup failed',
                );
            }
            throw error;
        } finally {
            this._importInProgress = false;
        }
    }

    /**
     * @param {import('./dictionary-database.js').DictionaryDatabase} dictionaryDatabase
     * @param {ArrayBuffer|Blob|null} archiveContent
     * @param {import('dictionary-importer').ImportDetails} details
     * @param {DictionaryArchiveOwnership} archiveOwnership
     * @returns {Promise<import('dictionary-importer').ImportResult>}
     * @throws {Error} If import setup throws before returning a structured import error.
     */
    async _importDictionary(dictionaryDatabase, archiveContent, details, archiveOwnership) {
        this._ignoreCancellation = false;
        this._termBankExperiments = snapshotTermBankExperiments(details);
        if (!dictionaryDatabase) {
            throw new Error('Invalid database');
        }
        if (!dictionaryDatabase.isPrepared()) {
            throw new Error('Database is not ready');
        }

        /** @type {Error[]} */
        const errors = [];
        const maxTransactionLength = 262144;
        const bulkAddProgressAllowance = 1000;
        const requestedTermEntryContentDedup = typeof details.enableTermEntryContentDedup === 'boolean' ? details.enableTermEntryContentDedup : null;
        const preserveCompressedMedia = details.preserveCompressedMedia === true;
        /** @type {'baseline'|'raw-bytes'} */
        const termContentStorageMode = (details.termContentStorageMode === 'baseline') ?
            'baseline' :
            'raw-bytes';
        this._skipImageMetadata = details.skipImageMetadata === true;
        this._skipMediaImport = details.skipMediaImport === true;
        const mediaResolutionConcurrency = Number.isFinite(details.mediaResolutionConcurrency) ?
            Math.trunc(/** @type {number} */ (details.mediaResolutionConcurrency)) :
            16;
        this._mediaResolutionConcurrency = Math.max(1, Math.min(32, mediaResolutionConcurrency));
        this._debugImportLogging = details.debugImportLogging === true;
        const requestedZipMaxWorkers = Number.isFinite(details.zipMaxWorkers) ? Math.max(1, Math.min(32, Math.trunc(/** @type {number} */ (details.zipMaxWorkers)))) : null;
        let zipMaxWorkers = requestedZipMaxWorkers ?? DEFAULT_ZIP_MAX_WORKERS;
        const zipChunkSize = Number.isFinite(details.zipChunkSize) ? Math.max(16 * 1024, Math.min(8 * 1024 * 1024, Math.trunc(/** @type {number} */ (details.zipChunkSize)))) : null;
        const requestedZipUseWebWorkers = typeof details.zipUseWebWorkers === 'boolean' ? details.zipUseWebWorkers : null;
        this._zipUseWebWorkers = requestedZipUseWebWorkers ?? true;
        const archiveSizeBytes = archiveContent instanceof Blob ? archiveContent.size : archiveContent?.byteLength;
        const autoZipMaxWorkersForLargeArchive = (
            requestedZipMaxWorkers === null &&
            typeof archiveSizeBytes === 'number' &&
            archiveSizeBytes >= LARGE_ARCHIVE_ZIP_MAX_WORKERS_THRESHOLD_BYTES
        );
        if (autoZipMaxWorkersForLargeArchive) {
            zipMaxWorkers = LARGE_ARCHIVE_ZIP_MAX_WORKERS;
        }
        const artifactFixedPackMinTotalRows = Number.isFinite(details.artifactFixedPackMinTotalRows) ?
            Math.max(0, Math.min(4_000_000, Math.trunc(/** @type {number} */ (details.artifactFixedPackMinTotalRows)))) :
            null;
        const termContentBlockTargetBytes = Number.isFinite(details.termContentBlockTargetBytes) ?
            Math.max(64 * 1024, Math.min(16 * 1024 * 1024, Math.trunc(/** @type {number} */ (details.termContentBlockTargetBytes)))) :
            null;
        const dictionaryTitleOverride = (
            typeof details.dictionaryTitleOverride === 'string' &&
            details.dictionaryTitleOverride.trim().length > 0
        ) ?
            details.dictionaryTitleOverride.trim() :
            null;
        const stage = dictionaryTitleOverride === null ? null : parseTransientUpdateTitleInfo(dictionaryTitleOverride);
        const updateToken = typeof details.updateSessionToken === 'string' ? details.updateSessionToken.trim() : '';
        const isStagedDictionaryUpdate = stage?.stage === 'update-staging' && stage.token === updateToken;
        this._wasmPreallocateChunkRows = details.wasmPreallocateChunkRows !== false;
        this._pendingImageMediaByPath.clear();
        this._imageMetadataByPath.clear();
        this._jsonQuotedStringCache.clear();
        this._reverseStringCache.clear();
        const importOptimizationFlags = {
            ...snapshotTermBankExperiments(details),
            termContentStorageMode,
            expectedTermContentImportBytes: void 0,
            artifactFixedPackMinTotalRows,
            queueTermContentWrites: !isStagedDictionaryUpdate,
            termContentBlockTargetBytes,
        };
        dictionaryDatabase.setImportOptimizationFlags(importOptimizationFlags);
        const tImportStart = Date.now();
        /** @type {Array<{phase: string, elapsedMs: number, startEpochMs: number, endEpochMs: number, details?: Record<string, unknown>}>} */
        const phaseTimings = [];
        /** @type {{termArchiveReadMs: number, termParseMs: number, termSerializationMs: number, bulkAddTermsMs: number, bulkAddTagsMetaMs: number, mediaResolveMs: number, mediaWriteMs: number, mediaZipBatchReadMs: number, mediaZipBatchInflateMs: number, mediaZipBatchCount: number, mediaZipBatchEntryCount: number, mediaZipBatchRangeBytes: number, mediaZipBatchCompressedBytes: number, mediaZipBatchUncompressedBytes: number, termFileNonParseWriteMs: number, termMetaReadMs: number, kanjiReadMs: number, kanjiMetaReadMs: number, tagReadMs: number}} */
        const step4TimingBreakdown = {
            termArchiveReadMs: 0,
            termParseMs: 0,
            termSerializationMs: 0,
            bulkAddTermsMs: 0,
            bulkAddTagsMetaMs: 0,
            mediaResolveMs: 0,
            mediaWriteMs: 0,
            mediaZipBatchReadMs: 0,
            mediaZipBatchInflateMs: 0,
            mediaZipBatchCount: 0,
            mediaZipBatchEntryCount: 0,
            mediaZipBatchRangeBytes: 0,
            mediaZipBatchCompressedBytes: 0,
            mediaZipBatchUncompressedBytes: 0,
            termFileNonParseWriteMs: 0,
            termMetaReadMs: 0,
            kanjiReadMs: 0,
            kanjiMetaReadMs: 0,
            tagReadMs: 0,
        };
        /** @type {{parserProfile?: (ReturnType<typeof consumeLastTermBankWasmParseProfile> & {parallelSkipReason?: string|null})|null, materializationMs?: number, chunkSinkMs?: number, chunkCount?: number, totalRows?: number}|null} */
        let lastFastTermBankReadProfile = null;
        /** @type {{readBytesMs?: number, decodeRowsMs?: number, reverseRowsMs?: number, metadataRebaseMs?: number, chunkSinkMs?: number, chunkCount?: number, totalRows?: number, rowChunkSize?: number, readingEqualsExpressionCount?: number, sequencePresentCount?: number, zeroScoreCount?: number, nonZeroScoreCount?: number, sharedGlossaryRowCount?: number, contentLengthExtendedCount?: number, avgContentLength?: number, avgExpressionLength?: number, avgReadingLength?: number}|null} */
        let lastArtifactTermBankReadProfile = null;

        /**
         * @param {string} phase
         * @param {number} startTime
         * @param {Record<string, unknown>} [phaseDetails]
         */
        const recordPhaseTiming = (phase, startTime, phaseDetails = {}) => {
            const endEpochMs = Date.now();
            const elapsedMs = Math.max(0, endEpochMs - startTime);
            const phaseTiming = {phase, elapsedMs, startEpochMs: startTime, endEpochMs, details: phaseDetails};
            phaseTimings.push(phaseTiming);
            this._logImport(`phase ${phase} ${elapsedMs}ms details=${JSON.stringify(phaseDetails)}`);
        };

        /**
         * @template {import('dictionary-database').ObjectStoreName} T
         * @param {T} objectStoreName
         * @param {import('dictionary-database').ObjectStoreData<T>[]} entries
         * @param {{trackProgress?: boolean}} [options]
         */
        const bulkAdd = async (objectStoreName, entries, {trackProgress = true} = {}) => {
            const entryCount = entries.length;
            let progressIndexIncrease = 0;
            if (trackProgress) {
                progressIndexIncrease = bulkAddProgressAllowance / Math.ceil(entryCount / maxTransactionLength);
                if (entryCount < maxTransactionLength) { progressIndexIncrease = bulkAddProgressAllowance; }
                if (entryCount === 0) {
                    this._progressData.index += progressIndexIncrease;
                }
            }

            for (let i = 0, chunkIndex = 0; i < entryCount; i += maxTransactionLength, ++chunkIndex) {
                this._throwIfCancelled();
                const count = Math.min(maxTransactionLength, entryCount - i);
                const tChunk = Date.now();

                try {
                    await dictionaryDatabase.bulkAdd(objectStoreName, entries, i, count);
                } catch (e) {
                    throw toError(e);
                }
                this._logImport(
                    `bulkAdd ${objectStoreName} chunk=${chunkIndex + 1} ` +
                    `rows=${count} elapsed=${Date.now() - tChunk}ms`,
                );

                if (trackProgress) {
                    this._progressData.index += progressIndexIncrease;
                    this._progress();
                }
            }
        };

        this._progressReset();

        configure({
            workerScripts: {
                deflate: [new URL('../../lib/z-worker.js', import.meta.url).href],
                inflate: [new URL('../../lib/z-worker.js', import.meta.url).href],
            },
            maxWorkers: zipMaxWorkers,
            useWebWorkers: this._zipUseWebWorkers,
            ...(zipChunkSize !== null ? {chunkSize: zipChunkSize} : {}),
        });

        // Read archive
        const tArchiveStart = Date.now();
        /** @type {import('dictionary-importer').ArchiveFileMap} */
        let fileMap;
        /** @type {import('@zip.js/zip.js').ZipReader<import('@zip.js/zip.js').BlobReader|import('@zip.js/zip.js').Uint8ArrayReader>|null} */
        let archiveReader = null;
        let archiveCatalog = 'zip.js';
        /** @type {import('dictionary-data').Index} */
        let index;
        /** @type {RawZipPayloadReader|null} */
        let earlyRawZipPayloadReader = null;
        try {
            if (archiveContent === null) {
                throw new Error('Archive content is no longer available');
            }
            // Start caching moderate native Blob archives (1..24 MiB) before index
            // parsing so archive I/O overlaps index validation and bulk setup.
            // Larger archives (>= 24 MiB) use worker-direct Blob reads instead.
            if (
                !this._disableTermBankWasmFastPath &&
                archiveContent instanceof Blob &&
                archiveContent.size >= 1024 * 1024 &&
                archiveContent.size < 8 * 1024 * 1024 &&
                RawZipPayloadReader.supportsArchive(archiveContent)
            ) {
                earlyRawZipPayloadReader = new RawZipPayloadReader(archiveContent);
                this._activeRawZipPayloadReader = earlyRawZipPayloadReader;
                earlyRawZipPayloadReader.prewarmWholeArchiveBytes();
            }
            ({fileMap, zipReader: archiveReader, catalog: archiveCatalog} = await this._getFilesFromArchive(archiveContent));
            archiveOwnership.own(archiveReader);
            index = await this._readAndValidateIndex(fileMap);
            // A staging row cannot double as its final title or the old
            // installation. Fail before creating a placeholder.
            if (details.replacementDictionaryTitle && (
                !isStagedDictionaryUpdate || dictionaryTitleOverride === index.title ||
                dictionaryTitleOverride === details.replacementDictionaryTitle
            )) {
                throw new Error('Invalid dictionary replacement staging title or token');
            }
        } catch (e) {
            recordPhaseTiming('archive-and-index', tArchiveStart, {ok: false});
            errors.push(toError(e));
            return {
                result: null,
                errors,
                debug: {phaseTimings},
            };
        }
        recordPhaseTiming('archive-and-index', tArchiveStart, {
            ok: true,
            fileCount: fileMap.size,
            catalog: archiveCatalog,
            indexVersion: typeof index.version === 'number' ? index.version : null,
            zipMaxWorkers,
            zipChunkSize,
            zipUseWebWorkers: this._zipUseWebWorkers,
            autoZipMaxWorkersForLargeArchive,
            archiveSizeBytes: archiveSizeBytes ?? null,
        });
        if (autoZipMaxWorkersForLargeArchive) {
            this._logImport(`large archive zip maxWorkers=${zipMaxWorkers} sizeBytes=${archiveSizeBytes}`);
        }
        this._logImport(`archive+index ${Date.now() - tArchiveStart}ms files=${fileMap.size}`);

        const sourceDictionaryTitle = index.title;
        const dictionaryTitle = dictionaryTitleOverride ?? sourceDictionaryTitle;
        const version = /** @type {import('dictionary-data').IndexVersion} */ (index.version);

        // Verify database is not already imported
        if (await dictionaryDatabase.dictionaryExists(dictionaryTitle)) {
            errors.push(new Error(`Dictionary ${dictionaryTitle} is already imported, skipped it.`));
            return {
                errors,
                result: null,
                debug: {phaseTimings},
            };
        }
        dictionaryDatabase.setImportDebugLogging(this._debugImportLogging);

        let termArtifactManifest = null;
        if (fileMap.has(TERM_BANK_ARTIFACT_MANIFEST_FILE)) {
            termArtifactManifest = await this._readTermArtifactManifest(fileMap);
        }
        const incompleteTermArtifactManifest = fileMap.has(TERM_BANK_ARTIFACT_MANIFEST_FILE) && (
            termArtifactManifest === null || termArtifactManifest.termBanksComplete === false
        );
        if (incompleteTermArtifactManifest) {
            // A partially accepted manifest is not evidence of complete terms.
            // Only the ordinary source banks may recover this import; discard
            // every artifact hint so pruning or sibling artifacts cannot win.
            if (![...fileMap.keys()].some((name) => /^term_bank_[0-9]+\.json$/.test(name))) {
                throw new Error('Incomplete packed term artifact manifest without source term banks');
            }
            termArtifactManifest = null;
        }
        if (termArtifactManifest !== null) {
            this._validateSharedGlossaryArtifactDescriptor(termArtifactManifest);
        }
        const usePrunedArtifactAuxFastPath = (
            termArtifactManifest?.prunedAuxFiles === true &&
            this._hasUsableArtifactTermSource(termArtifactManifest, fileMap)
        );

        // Files
        /** @type {import('dictionary-importer').QueryDetails} */
        const queryDetails = usePrunedArtifactAuxFastPath ?
            ARCHIVE_BANK_QUERY_DETAILS.slice(0, 2) :
            ARCHIVE_BANK_QUERY_DETAILS;
        const archiveFiles = Object.fromEntries(this._getArchiveFiles(fileMap, queryDetails));
        const termFiles = archiveFiles.termFiles ?? [];
        const termArtifactFiles = incompleteTermArtifactManifest ? [] : archiveFiles.termArtifactFiles ?? [];
        const termMetaFiles = archiveFiles.termMetaFiles ?? [];
        const kanjiFiles = archiveFiles.kanjiFiles ?? [];
        const kanjiMetaFiles = archiveFiles.kanjiMetaFiles ?? [];
        const tagFiles = archiveFiles.tagFiles ?? [];
        /** @type {import('dictionary-database').Tag[]} */
        const indexTags = [];
        if (!usePrunedArtifactAuxFastPath) { this._addOldIndexTags(index, indexTags, dictionaryTitle); }
        const useTermArtifactFiles = this._hasCompleteTermArtifactCoverage(
            termFiles,
            termArtifactFiles.map(({filename}) => filename),
        );
        const defaultEnableTermEntryContentDedup = true;
        const enableTermEntryContentDedup = requestedTermEntryContentDedup ?? defaultEnableTermEntryContentDedup;
        dictionaryDatabase.setTermEntryContentDedupEnabled(enableTermEntryContentDedup);
        const effectiveTermContentStorageMode = (
            termArtifactManifest !== null &&
            (
                termArtifactManifest.termContentMode === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME ||
                termArtifactManifest.termContentMode === 'raw-v4'
            )
        ) ?
            'raw-bytes' :
            termContentStorageMode;
        if (effectiveTermContentStorageMode !== termContentStorageMode) {
            dictionaryDatabase.setImportOptimizationFlags({
                ...importOptimizationFlags,
                termContentStorageMode: effectiveTermContentStorageMode,
            });
        }
        const packedTermArtifactEntry = (
            termArtifactManifest !== null &&
            typeof termArtifactManifest.packedFileName === 'string'
        ) ?
            fileMap.get(termArtifactManifest.packedFileName) :
            fileMap.get(TERM_BANK_PACKED_ARTIFACT_FILE);
        const packedMediaArtifactEntry = (
            termArtifactManifest !== null &&
            typeof termArtifactManifest.packedMediaFileName === 'string'
        ) ?
            fileMap.get(termArtifactManifest.packedMediaFileName) :
            fileMap.get(TERM_BANK_PACKED_MEDIA_ARTIFACT_FILE);
        const sharedGlossaryArtifactEntry = (
            termArtifactManifest !== null &&
            typeof termArtifactManifest.sharedGlossaryFileName === 'string'
        ) ?
            fileMap.get(termArtifactManifest.sharedGlossaryFileName) :
            fileMap.get(TERM_BANK_SHARED_GLOSSARY_ARTIFACT_FILE);
        const usePackedTermArtifactSource = (
            termArtifactManifest !== null &&
            typeof packedTermArtifactEntry !== 'undefined' &&
            this._hasCompleteTermArtifactCoverage(termFiles, termArtifactManifest.termBanksByArtifact.keys())
        );
        if (termArtifactManifest !== null && termFiles.length === 0 && !usePackedTermArtifactSource) {
            // With no ordinary source, every declared bank needs a standalone
            // replacement when the packed container is absent. A nonempty
            // subset alone must not qualify as a complete dictionary.
            const availableArtifactNames = new Set(termArtifactFiles.map(({filename}) => filename));
            for (const artifact of termArtifactManifest.termBanksByArtifact.keys()) {
                if (!availableArtifactNames.has(artifact)) {
                    throw new Error(`Missing declared term artifact: ${JSON.stringify(artifact)}`);
                }
            }
        }
        const sharedGlossaryPackedOffset = termArtifactManifest?.sharedGlossaryPackedOffset ?? null;
        const sharedGlossaryPackedLength = termArtifactManifest?.sharedGlossaryPackedLength ?? null;
        const sharedGlossaryCompression = termArtifactManifest?.sharedGlossaryCompression ?? null;
        const sharedGlossaryUncompressedLength = termArtifactManifest?.sharedGlossaryUncompressedLength ?? null;
        if (termArtifactManifest !== null) {
            this._validateSelectedSharedGlossaryArtifactSource(
                termArtifactManifest,
                useTermArtifactFiles,
                usePackedTermArtifactSource,
                typeof sharedGlossaryArtifactEntry !== 'undefined',
            );
        }
        /** @type {Uint8Array|null} */
        let packedTermArtifactBytes = null;
        /** @type {Uint8Array|null} */
        let packedMediaArtifactBytes = null;
        /** @type {Blob|null} */
        let packedMediaArtifactBlob = null;
        /** @type {Uint8Array|null} */
        let sharedGlossaryArtifactBytes = null;
        /** @type {Map<string, Uint8Array>|null} */
        let preloadedTermArtifactBytes = null;
        let packedTermArtifactPreloadMs = 0;
        let packedMediaArtifactPreloadMs = 0;
        let termArtifactPreloadMs = 0;
        let sharedGlossaryArtifactPreloadMs = 0;
        const useParallelPackedArtifactPreload = (
            termArtifactManifest !== null &&
            termArtifactManifest.packedMediaEntriesComplete &&
            termArtifactManifest.packedMediaEntries.length >= 100000 &&
            usePackedTermArtifactSource &&
            typeof packedMediaArtifactEntry !== 'undefined'
        );
        if (useParallelPackedArtifactPreload) {
            const tParallelPackedArtifactReadStart = Date.now();
            const [parallelPackedTermArtifactBytes, parallelPackedMediaArtifact] = await joinPromises([
                this._getData(/** @type {import('@zip.js/zip.js').Entry} */ (packedTermArtifactEntry), new Uint8ArrayWriter()),
                this._skipImageMetadata ?
                    this._getData(/** @type {import('@zip.js/zip.js').Entry} */ (packedMediaArtifactEntry), new BlobWriter()) :
                    this._getData(/** @type {import('@zip.js/zip.js').Entry} */ (packedMediaArtifactEntry), new Uint8ArrayWriter()),
            ]);
            packedTermArtifactBytes = parallelPackedTermArtifactBytes;
            if (parallelPackedMediaArtifact instanceof Blob) {
                packedMediaArtifactBlob = parallelPackedMediaArtifact;
            } else {
                packedMediaArtifactBytes = parallelPackedMediaArtifact;
            }
            const parallelPackedArtifactPreloadMs = Math.max(0, Date.now() - tParallelPackedArtifactReadStart);
            packedTermArtifactPreloadMs = parallelPackedArtifactPreloadMs;
            packedMediaArtifactPreloadMs = 0;
            this._logImport(
                `parallel packed artifact preload ${parallelPackedArtifactPreloadMs}ms ` +
                `termBytes=${packedTermArtifactBytes.byteLength} mediaBytes=${
                    packedMediaArtifactBytes instanceof Uint8Array ?
                        packedMediaArtifactBytes.byteLength :
                        (packedMediaArtifactBlob instanceof Blob ? packedMediaArtifactBlob.size : 0)
                }`,
            );
        } else if (useTermArtifactFiles || usePackedTermArtifactSource) {
            if (usePackedTermArtifactSource) {
                const tPackedArtifactReadStart = Date.now();
                packedTermArtifactBytes = await this._getData(/** @type {import('@zip.js/zip.js').Entry} */ (packedTermArtifactEntry), new Uint8ArrayWriter());
                packedTermArtifactPreloadMs = Math.max(0, Date.now() - tPackedArtifactReadStart);
                this._logImport(`packed term artifact preload ${packedTermArtifactPreloadMs}ms bytes=${packedTermArtifactBytes.byteLength}`);
            } else if (termArtifactFiles.length > 1) {
                const tPreloadArtifactStart = Date.now();
                preloadedTermArtifactBytes = await this._preloadTermArtifactFiles(termArtifactFiles);
                termArtifactPreloadMs = Math.max(0, Date.now() - tPreloadArtifactStart);
                this._logImport(`term artifact preload ${termArtifactPreloadMs}ms files=${preloadedTermArtifactBytes.size}`);
            }
        }
        if (packedTermArtifactBytes instanceof Uint8Array && termArtifactManifest !== null) {
            this._validatePackedTermArtifactManifest(termArtifactManifest, packedTermArtifactBytes.byteLength);
        }
        if (
            packedTermArtifactBytes instanceof Uint8Array &&
            Number.isInteger(sharedGlossaryPackedOffset) &&
            Number.isInteger(sharedGlossaryPackedLength)
        ) {
            const packedSharedGlossaryOffset = /** @type {number} */ (sharedGlossaryPackedOffset);
            const packedSharedGlossaryLength = /** @type {number} */ (sharedGlossaryPackedLength);
            if (
                packedSharedGlossaryOffset >= 0 &&
                packedSharedGlossaryLength > 0 &&
                packedSharedGlossaryOffset + packedSharedGlossaryLength <= packedTermArtifactBytes.byteLength
            ) {
                sharedGlossaryArtifactBytes = packedTermArtifactBytes.subarray(
                    packedSharedGlossaryOffset,
                    packedSharedGlossaryOffset + packedSharedGlossaryLength,
                );
            }
        }
        if (sharedGlossaryArtifactBytes === null && typeof sharedGlossaryArtifactEntry !== 'undefined') {
            const tSharedGlossaryReadStart = Date.now();
            sharedGlossaryArtifactBytes = await this._getData(/** @type {import('@zip.js/zip.js').Entry} */ (sharedGlossaryArtifactEntry), new Uint8ArrayWriter());
            sharedGlossaryArtifactPreloadMs = Math.max(0, Date.now() - tSharedGlossaryReadStart);
            this._logImport(`shared glossary artifact preload ${sharedGlossaryArtifactPreloadMs}ms bytes=${sharedGlossaryArtifactBytes.byteLength}`);
        }
        if (
            !useParallelPackedArtifactPreload &&
            packedMediaArtifactBytes === null &&
            packedMediaArtifactBlob === null &&
            termArtifactManifest !== null &&
            termArtifactManifest.packedMediaEntriesComplete &&
            termArtifactManifest.packedMediaEntries.length > 0 &&
            typeof packedMediaArtifactEntry !== 'undefined'
        ) {
            const tPackedMediaReadStart = Date.now();
            const usePackedMediaBlobPreload =
                this._skipImageMetadata &&
                termArtifactManifest.packedMediaEntries.length >= 2048;
            if (usePackedMediaBlobPreload) {
                packedMediaArtifactBlob = await this._getData(/** @type {import('@zip.js/zip.js').Entry} */ (packedMediaArtifactEntry), new BlobWriter());
            } else {
                packedMediaArtifactBytes = await this._getData(/** @type {import('@zip.js/zip.js').Entry} */ (packedMediaArtifactEntry), new Uint8ArrayWriter());
            }
            packedMediaArtifactPreloadMs = Math.max(0, Date.now() - tPackedMediaReadStart);
            this._logImport(
                `packed media artifact preload ${packedMediaArtifactPreloadMs}ms bytes=${
                    packedMediaArtifactBytes instanceof Uint8Array ?
                        packedMediaArtifactBytes.byteLength :
                        (packedMediaArtifactBlob instanceof Blob ? packedMediaArtifactBlob.size : 0)
                }`,
            );
        }
        if (termArtifactManifest !== null) {
            const packedMediaLength = packedMediaArtifactBytes instanceof Uint8Array ?
                packedMediaArtifactBytes.byteLength :
                (packedMediaArtifactBlob instanceof Blob ? packedMediaArtifactBlob.size : null);
            if (packedMediaLength !== null) {
                this._validatePackedMediaArtifactManifest(
                    termArtifactManifest.packedMediaEntries,
                    packedMediaLength,
                    preserveCompressedMedia,
                );
            }
        }
        const useCompressedSharedGlossaryArtifact = termArtifactManifest?.termContentMode === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME;
        if (
            sharedGlossaryArtifactBytes instanceof Uint8Array &&
            sharedGlossaryCompression === 'zstd' &&
            !useCompressedSharedGlossaryArtifact
        ) {
            try {
                await initializeTermContentZstd();
                const exactOutputSize = /** @type {number} */ (sharedGlossaryUncompressedLength);
                const decompressedGlossary = /** @type {unknown} */ (
                    zstdDecompress(sharedGlossaryArtifactBytes, {
                        defaultHeapSize: exactOutputSize,
                        maxOutputSize: exactOutputSize,
                    })
                );
                if (!(decompressedGlossary instanceof Uint8Array)) {
                    throw new TypeError('Shared glossary decompressor returned invalid bytes');
                }
                if (
                    sharedGlossaryUncompressedLength !== null &&
                    decompressedGlossary.byteLength !== sharedGlossaryUncompressedLength
                ) {
                    throw new Error(
                        `Shared glossary decoded length mismatch: expected ${sharedGlossaryUncompressedLength}, got ${decompressedGlossary.byteLength}`,
                    );
                }
                sharedGlossaryArtifactBytes = decompressedGlossary;
            } catch (e) {
                logTermContentZstdError(e);
                throw e;
            }
        }
        const usePackedTermArtifact = (
            packedTermArtifactBytes !== null &&
            termArtifactManifest !== null &&
            usePackedTermArtifactSource
        );
        const packedTermArtifactManifest = usePackedTermArtifact ? termArtifactManifest : null;
        /** @type {number|null} */
        let totalArtifactTermRows = termArtifactManifest === null ? null : 0;
        if (termArtifactManifest !== null) {
            for (const {rows} of termArtifactManifest.termBanksByArtifact.values()) {
                if (
                    rows === null ||
                    totalArtifactTermRows === null ||
                    rows > Number.MAX_SAFE_INTEGER - totalArtifactTermRows
                ) {
                    totalArtifactTermRows = null;
                    break;
                }
                totalArtifactTermRows += rows;
            }
        }
        const expectedTermContentImportBytes = (
            effectiveTermContentStorageMode === 'raw-bytes'
        ) ?
            this._estimateExpectedTermContentImportBytes(
                packedTermArtifactBytes,
                sharedGlossaryArtifactBytes,
                termArtifactManifest,
                preloadedTermArtifactBytes,
                termArtifactFiles,
            ) :
            null;
        const expectedTermRecordImportBytes = this._getExpectedTermRecordImportBytes(totalArtifactTermRows);
        const rawTermBankSourceBytes = useTermArtifactFiles || usePackedTermArtifact ? null : this._getRawTermBankSourceBytes(termFiles);
        const earlyArchiveHasImageMediaFiles = this._archiveHasImageMediaFiles(fileMap);
        const allowNativeImageProjection = (
            isNativeImageProjectionSourceSizeEligible(rawTermBankSourceBytes) ||
            (
                earlyArchiveHasImageMediaFiles &&
                rawTermBankSourceBytes !== null &&
                (fileMap.size >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT || rawTermBankSourceBytes >= 64 * 1024 * 1024)
            )
        );
        this._prepareExactLookupRoute = (rawTermBankSourceBytes ?? 0) >= MIN_EXACT_LOOKUP_SOURCE_BYTES;
        /** @type {import('dictionary-importer').ImportExperiments & {termContentStorageMode: 'baseline'|'raw-bytes', expectedTermContentImportBytes?: number, expectedTermRecordImportBytes?: number, rawTermBankSourceBytes?: number, artifactFixedPackMinTotalRows: number|null, queueTermContentWrites: boolean, mediaHintFastScan?: boolean}} */
        const importOptimizationOptions = {
            ...snapshotTermBankExperiments(details),
            termContentStorageMode: effectiveTermContentStorageMode,
            artifactFixedPackMinTotalRows,
            queueTermContentWrites: !isStagedDictionaryUpdate,
        };
        if (expectedTermContentImportBytes !== null) {
            importOptimizationOptions.expectedTermContentImportBytes = expectedTermContentImportBytes;
        }
        if (expectedTermRecordImportBytes !== null) {
            importOptimizationOptions.expectedTermRecordImportBytes = expectedTermRecordImportBytes;
        }
        if (rawTermBankSourceBytes !== null) {
            importOptimizationOptions.rawTermBankSourceBytes = rawTermBankSourceBytes;
        }
        if (!this._skipMediaImport && earlyArchiveHasImageMediaFiles) {
            importOptimizationOptions.mediaHintFastScan = true;
        }
        dictionaryDatabase.setImportOptimizationFlags(importOptimizationOptions);
        /** @type {Array<import('@zip.js/zip.js').Entry|{filename: string}>} */
        const activeTermFiles = packedTermArtifactManifest !== null ?
            this._createPackedTermArtifactFiles(packedTermArtifactManifest.termBanksByArtifact) :
            (useTermArtifactFiles ? termArtifactFiles : termFiles);
        this._logImport(
            `banks terms=${activeTermFiles.length} termArtifacts=${termArtifactFiles.length} ` +
            `termMeta=${termMetaFiles.length} kanji=${kanjiFiles.length} kanjiMeta=${kanjiMetaFiles.length} tags=${tagFiles.length} ` +
            `useArtifactTerms=${String(useTermArtifactFiles || usePackedTermArtifact)} packedTermArtifact=${String(packedTermArtifactBytes !== null)} ` +
            `prunedArtifactAux=${String(usePrunedArtifactAuxFastPath)} ` +
            `termContentDedup=${String(enableTermEntryContentDedup)} ` +
            `preloadedTermArtifacts=${String(preloadedTermArtifactBytes !== null)} ` +
            `expectedTermContentImportBytes=${String(expectedTermContentImportBytes)} ` +
            `expectedTermRecordImportBytes=${String(expectedTermRecordImportBytes)} ` +
            `rawTermBankSourceBytes=${String(rawTermBankSourceBytes)}`,
        );

        // Load and import data
        const prefixWildcardsSupported = !!details.prefixWildcardsSupported;

        // Term files are doubled due to media importing.
        // This transition enters "Importing data".
        // Reserve a real work range for deferred media, separate from term rows.
        const deferredMediaProgressAllowance = this._skipMediaImport ? 0 : bulkAddProgressAllowance;
        this._progressNextStep(deferredMediaProgressAllowance + (activeTermFiles.length * 2 + termMetaFiles.length + kanjiFiles.length + kanjiMetaFiles.length + tagFiles.length + (indexTags.length > 0 ? 1 : 0)) * bulkAddProgressAllowance);
        const previousProgressInterval = this._progressMinIntervalMs;
        this._setProgressInterval(IMPORT_DATA_PROGRESS_MIN_INTERVAL_MS);

        let importSuccess = false;
        let preloadedStyles = null;

        /** @type {import('dictionary-importer').SummaryCounts} */
        const counts = {
            terms: {total: 0},
            termMeta: {total: 0},
            kanji: {total: 0},
            kanjiMeta: {total: 0},
            tagMeta: {total: 0},
            media: {total: 0},
        };

        const yomitanVersion = typeof details.yomitanVersion === 'string' ? details.yomitanVersion : '';
        /** @type {import('dictionary-importer').SummaryDetails} */
        let summaryDetails = {prefixWildcardsSupported, counts, styles: '', yomitanVersion, importSuccess};

        let summary = this._createSummary(dictionaryTitle, version, index, summaryDetails);
        if (sourceDictionaryTitle !== dictionaryTitle) {
            summary.sourceTitle = sourceDictionaryTitle;
        }
        if (isStagedDictionaryUpdate) {
            summary.transientUpdateStage = 'update-staging';
            summary.updateSessionToken = updateToken;
        }
        const rawZipPayloadReader = earlyRawZipPayloadReader ?? (
            RawZipPayloadReader.supportsArchive(archiveContent) ?
                new RawZipPayloadReader(archiveContent) :
                null
        );
        this._activeRawZipPayloadReader = rawZipPayloadReader;
        const termBankSourcePipeline = new TermBankSourcePipeline({
            termFiles: activeTermFiles,
            enabled: !this._disableTermBankWasmFastPath && !useTermArtifactFiles && !usePackedTermArtifact,
            read: async (termFile, signal) => await this._getData(
                /** @type {import('@zip.js/zip.js').Entry} */ (termFile),
                new Uint8ArrayWriter(),
                signal,
            ),
            ...(rawZipPayloadReader === null ?
                {} :
                {readCompressed: async (termFile, signal) => await rawZipPayloadReader.read(termFile, signal, true)}),
            ...(rawZipPayloadReader !== null && archiveContent !== null ? {directArchive: archiveContent} : {}),
        });
        const uncompressedImportRunPlan = termBankSourcePipeline.createImportRunPlan(0);
        const compressedImportRunPlan = termBankSourcePipeline.createCompressedImportRunPlan(0);
        let acceptMediaPrefetch = true;
        /** @type {ReturnType<typeof startSourceZipMediaPreparation>} */
        let sourceMediaPreparation = null;
        /** @type {ReturnType<typeof startSmallSourceZipMediaWorker>} */
        let smallSourceMediaPreparation = null;
        /** @type {import('./source-zip-media-preparation.js').SmallSourceZipMediaEntry[]|null} */
        let deferredSmallSourceMediaEntries = null;
        const stagedSourceMedia = {
            preparation: /** @type {Promise<import('./source-zip-media-preparation.js').SpeculativeSourceMedia|null>|null} */ (null),
            write: /** @type {ReturnType<import('./dictionary-database.js').DictionaryDatabase['stageGenerationMediaPayload']>|ReturnType<import('./dictionary-database.js').DictionaryDatabase['stageGenerationMediaPayloadRanges']>|null} */ (null),
            failure: /** @type {Error|null} */ (null),
        };
        let bulkImportStartedForMedia = false;
        let directMediaPortAttached = false;
        /** @type {import('./dictionary-generation-media-store.js').GenerationMediaGeometry|null} */
        let pendingMediaGeometry = null;
        /** @type {ReturnType<typeof createIncrementalGenerationMediaRestrictor>} */
        let incrementalMediaRestrictor = null;
        let incrementalMediaRestrictorVersion = 0;
        let incrementalMediaRestrictorChunkCursor = 0;
        /** @type {Array<{geometry: import('./dictionary-generation-media-store.js').GenerationMediaGeometry, offset: number, data: Blob|Uint8Array, expectedTotalBytes?: number}>} */
        const pendingEarlyMediaRanges = [];
        /**
         * Opens the staged media range writer and attaches a direct MessagePort
         * from the preparation worker straight to the OPFS I/O worker when available.
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
         */
        const ensureStagedMediaRangeWriter = (geometry) => {
            if (stagedSourceMedia.write === null) {
                stagedSourceMedia.write = dictionaryDatabase.stageGenerationMediaPayloadRanges(geometry);
            }
            const staged = stagedSourceMedia.write;
            if (
                !directMediaPortAttached &&
                sourceMediaPreparation !== null &&
                typeof sourceMediaPreparation.attachDirectWritePort === 'function' &&
                'acquireDirectWritePort' in staged &&
                typeof staged.acquireDirectWritePort === 'function'
            ) {
                const direct = staged.acquireDirectWritePort();
                if (direct !== null) {
                    directMediaPortAttached = true;
                    if (!sourceMediaPreparation.attachDirectWritePort(direct.port, direct.payloadOffset, direct.maxDataBytes, geometry)) {
                        try { direct.port.close(); } catch (_) { /* ignore */ }
                    }
                }
            }
        };
        /**
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
         */
        const handlePreparedMediaGeometry = (geometry) => {
            if (!acceptMediaPrefetch || this._isCancelled() || stagedSourceMedia.failure !== null) { return; }
            if (incrementalMediaRestrictor === null && (geometry.version === 4 || geometry.version === 5)) {
                incrementalMediaRestrictor = createIncrementalGenerationMediaRestrictor(geometry, true);
                if (incrementalMediaRestrictor !== null) {
                    incrementalMediaRestrictorVersion = geometry.version;
                }
            }
            if (!bulkImportStartedForMedia) {
                pendingMediaGeometry = geometry;
                return;
            }
            try {
                ensureStagedMediaRangeWriter(geometry);
            } catch (error) {
                stagedSourceMedia.failure = toError(error);
            }
        };
        /**
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
         * @param {number} offset
         * @param {number} size
         * @param {number} [expectedTotalBytes]
         */
        const forwardDirectMediaRange = (geometry, offset, size, expectedTotalBytes) => {
            if (!acceptMediaPrefetch || this._isCancelled() || stagedSourceMedia.failure !== null) { return; }
            try {
                const staged = stagedSourceMedia.write;
                if (staged === null || !('recordDirectRange' in staged) || typeof staged.recordDirectRange !== 'function') {
                    throw new Error('Direct media range arrived without an active range writer');
                }
                void geometry;
                staged.recordDirectRange(offset, size, expectedTotalBytes);
            } catch (error) {
                stagedSourceMedia.failure = toError(error);
            }
        };
        /**
         * @param {import('./dictionary-generation-media-store.js').GenerationMediaGeometry} geometry
         * @param {number} offset
         * @param {Blob|Uint8Array} data
         * @param {number} [expectedTotalBytes]
         */
        const forwardPreparedMediaRange = (geometry, offset, data, expectedTotalBytes) => {
            if (!acceptMediaPrefetch || this._isCancelled() || stagedSourceMedia.failure !== null) { return; }
            if (!bulkImportStartedForMedia) {
                pendingEarlyMediaRanges.push({geometry, offset, data, expectedTotalBytes});
                return;
            }
            try {
                ensureStagedMediaRangeWriter(geometry);
                const staged = stagedSourceMedia.write;
                if (staged === null || !('appendRange' in staged)) { return; }
                void staged.appendRange(offset, data, expectedTotalBytes).catch((error) => {
                    stagedSourceMedia.failure = toError(error);
                });
            } catch (error) {
                stagedSourceMedia.failure = toError(error);
            }
        };
        const hasMdictMediaFilesForEarlyPrune = (
            !this._skipMediaImport &&
            packedTermArtifactBytes !== null &&
            usePrunedArtifactAuxFastPath &&
            [...fileMap.keys()].some((path) => path.startsWith('mdict-media/'))
        );
        const hasPreloadedCompleteMediaArtifact = (
            termArtifactManifest?.includesMediaFiles === true &&
            termArtifactManifest.packedMediaEntriesComplete &&
            (packedMediaArtifactBytes !== null || packedMediaArtifactBlob !== null)
        );
        const hasUnpreloadedArchiveMedia = (
            !this._skipMediaImport &&
            (
                hasMdictMediaFilesForEarlyPrune ||
                (!hasPreloadedCompleteMediaArtifact && (
                    termArtifactManifest?.includesMediaFiles === true ||
                    earlyArchiveHasImageMediaFiles
                ))
            )
        );
        const earlyPrunesArchive = (
            packedTermArtifactBytes !== null &&
            usePrunedArtifactAuxFastPath &&
            (!preserveCompressedMedia || this._skipImageMetadata) &&
            !hasUnpreloadedArchiveMedia
        );
        const earlyHasArchiveImageMediaFiles = earlyPrunesArchive ? false : earlyArchiveHasImageMediaFiles;
        const earlyUseMediaPipeline = !this._skipMediaImport && (earlyHasArchiveImageMediaFiles || termArtifactManifest?.includesMediaFiles === true);
        let admittedOrderedWindows = false;
        /** @type {(() => void)|null} */
        let startParallelTermBankPrestart = null;
        let parallelTermBankPrestarted = false;
        let prewarmDirectBlobReader = false;
        if (!earlyPrunesArchive) {
            // Start parser worker prewarm, small-ZIP read, and speculative dense
            // media validation before the placeholder SQLite write commits.
            if (
                version === 3 &&
                !this._disableTermBankWasmFastPath &&
                !useTermArtifactFiles &&
                !usePackedTermArtifact &&
                (!earlyUseMediaPipeline || this._usePrecomputedContentForMediaRows) &&
                enableTermEntryContentDedup &&
                effectiveTermContentStorageMode === 'raw-bytes' &&
                activeTermFiles.length >= 4
            ) {
                void prewarmParallelTermBankParser(this._termBankExperiments);
                const usesWorkerDirectBlobSource = (
                    compressedImportRunPlan !== null &&
                    typeof compressedImportRunPlan.directBlobSource !== 'undefined' &&
                    canUseParallelTermBankParser()
                );
                if (usesWorkerDirectBlobSource) {
                    prewarmDirectBlobReader = (
                        earlyUseMediaPipeline &&
                        archiveContent instanceof Blob &&
                        archiveContent.size <= 128 * 1024 * 1024
                    );
                } else {
                    admittedOrderedWindows = (
                        compressedImportRunPlan !== null &&
                        compressedImportRunPlan.files.length === termFiles.length &&
                        !isStagedDictionaryUpdate &&
                        !earlyUseMediaPipeline && !earlyHasArchiveImageMediaFiles
                    ) && rawZipPayloadReader?.admitOrderedTermZipWindows(compressedImportRunPlan.files) === true;
                    if (!admittedOrderedWindows && compressedImportRunPlan !== null) {
                        rawZipPayloadReader?.prewarmWholeArchiveBytes();
                        if (compressedImportRunPlan.files.length === termFiles.length && !isStagedDictionaryUpdate) {
                            rawZipPayloadReader?.admitContiguousTermBankPrefetch(compressedImportRunPlan.files);
                        }
                    }
                }
                const earlyUseMediaDirectArtifact = (
                    earlyUseMediaPipeline &&
                    this._skipImageMetadata &&
                    this._wasmPassThroughTermContent &&
                    this._usePrecomputedContentForMediaRows
                );
                if (
                    compressedImportRunPlan !== null &&
                    rawTermBankSourceBytes !== null &&
                    rawTermBankSourceBytes >= 32 * 1024 * 1024 &&
                    !isStagedDictionaryUpdate &&
                    termArtifactManifest === null &&
                    effectiveTermContentStorageMode === 'raw-bytes' &&
                    termContentStorageMode === 'raw-bytes' &&
                    (!earlyUseMediaPipeline || earlyUseMediaDirectArtifact) &&
                    dictionaryDatabase.canPrestartGroupLocalPrecompressedContent?.() === true
                ) {
                    const prestartPlan = compressedImportRunPlan;
                    startParallelTermBankPrestart = () => {
                        if (parallelTermBankPrestarted) { return; }
                        parallelTermBankPrestarted = true;
                        prestartParallelTermBankCompressedLazy(
                            prestartPlan.loaders,
                            prestartPlan.estimatedByteLengths,
                            version,
                            {
                                ...this._termBankExperiments,
                                initialContentBytesPerRow: this._termBankWasmInitialContentBytesPerRow,
                                mediaHintFastScan: earlyUseMediaPipeline,
                                projectImagePaths: earlyUseMediaDirectArtifact && allowNativeImageProjection,
                                deduplicateProjectedMedia: earlyUseMediaDirectArtifact && this._skipImageMetadata && allowNativeImageProjection,
                                validateGlossaryTypes: true,
                                computeContentHashes: enableTermEntryContentDedup,
                                emitContentSlab: enableTermEntryContentDedup,
                                emitTokenBinaryContent: true,
                                emitTermByteLists: false,
                                prepareLookupIndexes: true,
                                prepareLookupRoute: this._prepareExactLookupRoute,
                                omitPreparedPlanStrings: this._prepareExactLookupRoute,
                                precompressTermContentBlocks: true,
                                onWorkersDraining: () => { sourceMediaPreparation?.boost?.(); },
                                ...(prestartPlan.directBlobSource ? {directBlobSource: prestartPlan.directBlobSource} : {}),
                                maxPendingChunks: 2,
                            },
                            () => this._isCancelled(),
                            prestartPlan.files.length === activeTermFiles.length,
                        );
                    };
                }
                // Prestart non-dense-media compressed archives (>= 32 MiB raw)
                // right before placeholder SQLite write and startBulkImport so
                // ZIP read, inflate, and WASM parsing hide setup fsync stalls
                // without contending with dense-media sub-port workers.
            }
            const canWriteGenerationMediaEarly = (
                typeof dictionaryDatabase.canPrepareGenerationMedia === 'function' ?
                    dictionaryDatabase.canPrepareGenerationMedia() :
                    (typeof dictionaryDatabase.canWriteGenerationMedia === 'function' && dictionaryDatabase.canWriteGenerationMedia())
            );
            const canWriteExternalMediaBlobEarly = (
                typeof dictionaryDatabase.canWriteExternalMediaBlob === 'function' ?
                    dictionaryDatabase.canWriteExternalMediaBlob() :
                    typeof dictionaryDatabase.appendMediaContentBlob === 'function'
            );
            try {
                if (
                    earlyUseMediaPipeline &&
                    this._skipImageMetadata &&
                    termArtifactManifest === null &&
                    !usePackedTermArtifact &&
                    !useTermArtifactFiles &&
                    !fileMap.has('styles.css') &&
                    fileMap.size >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT &&
                    archiveCatalog === 'dense-zip' &&
                    archiveContent instanceof Blob &&
                    rawZipPayloadReader !== null &&
                    (canWriteGenerationMediaEarly || canWriteExternalMediaBlobEarly)
                ) {
                    sourceMediaPreparation = startSourceZipMediaPreparation(
                        archiveContent,
                        () => this._isCancelled(),
                        forwardPreparedMediaRange,
                        fileMap instanceof DenseZipFileMap ? fileMap.exportCompactDirectory() : null,
                        canWriteExternalMediaBlobEarly,
                        canWriteGenerationMediaEarly,
                        canWriteGenerationMediaEarly,
                        getCompiledTermBankWasmModule(),
                        {onGeometryReady: handlePreparedMediaGeometry, onDirectPayloadRange: forwardDirectMediaRange},
                    );
                    if (sourceMediaPreparation !== null && canWriteGenerationMediaEarly) {
                        dictionaryDatabase.prewarmGenerationMediaImportWorker?.();
                    }
                } else if (
                    earlyUseMediaPipeline &&
                    this._skipImageMetadata &&
                    termArtifactManifest === null &&
                    !usePackedTermArtifact &&
                    !useTermArtifactFiles &&
                    archiveCatalog === 'dense-zip' &&
                    archiveContent instanceof Blob &&
                    rawZipPayloadReader !== null &&
                    typeof dictionaryDatabase.appendMediaContentBytes === 'function' &&
                    typeof dictionaryDatabase.bulkAddExternalMediaRows === 'function' &&
                    typeof dictionaryDatabase.flushMediaContentImportWrites === 'function' &&
                    typeof Worker === 'function'
                ) {
                    /** @type {import('./source-zip-media-preparation.js').SmallSourceZipMediaEntry[]} */
                    const smallImageEntries = [];
                    let totalComp = 0;
                    let totalUncomp = 0;
                    let smallEligible = true;
                    for (const [path, entry] of fileMap) {
                        const mediaType = getImageMediaTypeFromFileName(path);
                        if (mediaType === null) { continue; }
                        if (Reflect.has(entry, 'bytes') || Reflect.get(entry, 'encrypted') === true) {
                            smallEligible = false;
                            break;
                        }
                        const offset = /** @type {unknown} */ (Reflect.get(entry, 'offset'));
                        const compressedSize = /** @type {unknown} */ (Reflect.get(entry, 'compressedSize'));
                        const uncompressedSize = /** @type {unknown} */ (Reflect.get(entry, 'uncompressedSize'));
                        const compressionMethod = /** @type {unknown} */ (Reflect.get(entry, 'compressionMethod'));
                        const signature = /** @type {unknown} */ (Reflect.get(entry, 'signature'));
                        if (
                            typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
                            typeof compressedSize !== 'number' || !Number.isSafeInteger(compressedSize) || compressedSize < 0 ||
                            typeof uncompressedSize !== 'number' || !Number.isSafeInteger(uncompressedSize) || uncompressedSize <= 0 ||
                            (compressionMethod !== 0 && compressionMethod !== 8) ||
                            typeof signature !== 'number'
                        ) {
                            smallEligible = false;
                            break;
                        }
                        totalComp += compressedSize;
                        totalUncomp += uncompressedSize;
                        if (totalComp > 32 * 1024 * 1024 || totalUncomp > 32 * 1024 * 1024) {
                            smallEligible = false;
                            break;
                        }
                        smallImageEntries.push({
                            filename: path,
                            mediaType,
                            offset,
                            compressedSize,
                            uncompressedSize,
                            compressionMethod,
                            signature: signature >>> 0,
                        });
                        if (smallImageEntries.length >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT) {
                            smallEligible = false;
                            break;
                        }
                    }
                    if (smallEligible && smallImageEntries.length >= 16) {
                        deferredSmallSourceMediaEntries = smallImageEntries;
                    }
                }
                if (prewarmDirectBlobReader && sourceMediaPreparation === null && deferredSmallSourceMediaEntries === null) {
                    rawZipPayloadReader?.prewarmWholeArchiveBytes();
                }
            } catch (error) {
                sourceMediaPreparation?.cancel();
                const disposePipeline = termBankSourcePipeline.dispose();
                await Promise.allSettled([
                    cancelPrestartedParallelTermBankRun(compressedImportRunPlan?.loaders ?? null),
                    disposePipeline,
                ]);
                throw error;
            }
        }
        let dictionarySummaryPrimaryKey;
        let styles = '';
        let sharedGlossaryArtifactBaseOffset = 0;
        let sharedGlossaryArtifactAppendMs = 0;
        const tImportBanksStart = Date.now();
        const eventLoopYielder = createEventLoopYielder();
        /** @type {DictionaryImportSession} */
        let importSession;
        /** @type {ReturnType<DictionaryImporter['_selectSourceZipWorkerPolicy']>} */
        let zipWorkerPolicy;
        try {
            if (startParallelTermBankPrestart !== null) {
                startParallelTermBankPrestart();
                await flushPrestartedParallelTermBankDispatch(compressedImportRunPlan?.loaders ?? null);
            }
            dictionarySummaryPrimaryKey = await dictionaryDatabase.addWithResult('dictionaries', summary);
            importSession = new DictionaryImportSession({
                dictionaryDatabase,
                dictionaryTitle,
                dictionarySummaryPrimaryKey,
                errors,
                archiveReader,
                disposeParser: disposeParallelTermBankParser,
            });
            zipWorkerPolicy = this._selectSourceZipWorkerPolicy(
                termBankSourcePipeline,
                activeTermFiles,
                requestedZipUseWebWorkers,
            );
            this._zipUseWebWorkers = zipWorkerPolicy.useWebWorkers;
            this._logImport(
                `source zip workers=${String(zipWorkerPolicy.useWebWorkers)} ` +
                `autoDisabled=${String(zipWorkerPolicy.autoDisabled)} ` +
                `firstBatchFiles=${zipWorkerPolicy.firstBatchFileCount}/${activeTermFiles.length}`,
            );
            importSession.setSourcePipeline(termBankSourcePipeline);
            archiveOwnership.transfer(archiveReader);
        } catch (error) {
            sourceMediaPreparation?.cancel();
            const disposePipeline = termBankSourcePipeline.dispose();
            await Promise.allSettled([
                cancelPrestartedParallelTermBankRun(compressedImportRunPlan?.loaders ?? null),
                disposePipeline,
            ]);
            throw error;
        }
        let initialSourcePrefetch = {fileCount: 0, estimatedBytes: 0};
        // Overlap only referenced, metadata-free media with term processing.
        // The final join keeps the archive alive until every started read settles.
        let mediaPrefetch = Promise.resolve();
        /** @type {Error|null} */
        let mediaPrefetchFailure = null;
        /** @type {import('dictionary-database').MediaDataArrayBufferContent[]} */
        const prefetchedNoMetadataMedia = [];
        let mediaPrefetchRemainingBytes = 4 * 1024 * 1024;
        let mediaPrefetchRemainingEntries = 256;
        /** @type {import('./dictionary-generation-media-store.js').GenerationMediaDescriptor|null} */
        let sourceGenerationMedia = null;
        let sourcePackedMediaEntryCount = 0;
        let sourcePackedMediaBytes = 0;
        let sourcePackedMediaAppendMs = 0;
        let sourcePackedMediaParallel = false;
        let sourcePackedMediaEarlyPayload = false;
        /** @type {Promise<import('dictionary-database').Tag[]>|null} */
        let prefetchedTagBank = null;
        /** @type {Promise<string>|null} */
        let prefetchedStyles = null;
        const convertTag = this._convertTagBankEntry.bind(this);
        const firstTagBank = tagFiles[0];
        const discardStagedSourceMedia = async () => {
            await stagedSourceMedia.preparation;
            await stagedSourceMedia.write?.discard();
            stagedSourceMedia.write = null;
        };

        try {
            // Start the bounded first read before transaction and media setup so
            // ZIP worker startup is not paid on the term-processing critical path.
            if (compressedImportRunPlan === null) {
                initialSourcePrefetch = termBankSourcePipeline.prefetchNext(0);
            }
            if (earlyPrunesArchive) {
                const stylesFile = fileMap.get('styles.css');
                if (typeof stylesFile !== 'undefined') {
                    preloadedStyles = await this._getData(stylesFile, new TextWriter());
                }
                fileMap.clear();
                await importSession.closeArchive();
                this._logImport('released source archive after packed artifact preload');
            }
            const hasArchiveImageMediaFiles = earlyPrunesArchive ? this._archiveHasImageMediaFiles(fileMap) : earlyHasArchiveImageMediaFiles;
            const hasUsableArtifactMediaFiles = termArtifactManifest?.includesMediaFiles === true;
            const useMediaPipeline = (
                !this._skipMediaImport &&
                (hasArchiveImageMediaFiles || hasUsableArtifactMediaFiles)
            );
            // Overlap parser startup with opening the bulk import session when
            // archive pruning deferred it past placeholder insertion.
            if (
                earlyPrunesArchive &&
                version === 3 &&
                !this._disableTermBankWasmFastPath &&
                !useTermArtifactFiles &&
                !usePackedTermArtifact &&
                (!useMediaPipeline || this._usePrecomputedContentForMediaRows) &&
                enableTermEntryContentDedup &&
                effectiveTermContentStorageMode === 'raw-bytes' &&
                activeTermFiles.length >= 4
            ) {
                void prewarmParallelTermBankParser(this._termBankExperiments);
            }
            // Only fresh, complete compressed groups can use the sparse index.
            // The database samples actual overlap and restores the exact index
            // if the source changes shape or exhausts its duplicate-byte budget.
            const plainSparseSource = (
                !useMediaPipeline && !hasArchiveImageMediaFiles &&
                termMetaFiles.length === 0 && termFiles.length >= 40 && termFiles.length <= 80 &&
                rawTermBankSourceBytes !== null &&
                rawTermBankSourceBytes >= 128 * 1024 * 1024 && rawTermBankSourceBytes <= 192 * 1024 * 1024
            );
            const mediaSparseSource = (
                useMediaPipeline && hasArchiveImageMediaFiles &&
                this._skipImageMetadata && this._wasmPassThroughTermContent && this._usePrecomputedContentForMediaRows &&
                globalThis.navigator?.hardwareConcurrency === 2 && termFiles.length >= 80 && termFiles.length <= 384 &&
                rawTermBankSourceBytes !== null &&
                rawTermBankSourceBytes >= 256 * 1024 * 1024 && rawTermBankSourceBytes <= 768 * 1024 * 1024
            );
            const sampleSparseTermContent =
                this._termBankExperiments.experimentalGroupLocalContentDedup === false &&
                compressedImportRunPlan !== null && version === 3 &&
                enableTermEntryContentDedup && effectiveTermContentStorageMode === 'raw-bytes' &&
                termContentStorageMode === 'raw-bytes' && !isStagedDictionaryUpdate &&
                (plainSparseSource || mediaSparseSource);
            // The synchronous first-file writer avoids .crswap copies on fresh
            // compressed-bank imports with substantial term or media payloads.
            // The database still proves an empty, exclusive legacy storage root
            // and writes the journal first.
            const useFreshLegacyContentWriter = (
                version === 3 && compressedImportRunPlan !== null &&
                effectiveTermContentStorageMode === 'raw-bytes' &&
                !useTermArtifactFiles && !usePackedTermArtifact && !isStagedDictionaryUpdate &&
                rawTermBankSourceBytes !== null &&
                (
                    rawTermBankSourceBytes >= 32 * 1024 * 1024 ||
                    (archiveContent instanceof Blob && archiveContent.size >= 64 * 1024 * 1024)
                )
            );
            if (
                !admittedOrderedWindows &&
                version === 3 && compressedImportRunPlan !== null &&
                compressedImportRunPlan.files.length === termFiles.length &&
                effectiveTermContentStorageMode === 'raw-bytes' &&
                !useTermArtifactFiles && !usePackedTermArtifact && !isStagedDictionaryUpdate &&
                !useMediaPipeline && !hasArchiveImageMediaFiles
            ) {
                admittedOrderedWindows = rawZipPayloadReader?.admitOrderedTermZipWindows(compressedImportRunPlan.files) === true;
            }
            if (compressedImportRunPlan !== null && tagFiles.length === 1) {
                const tagBankMetadata = /** @type {{uncompressedSize?: unknown, compressedSize?: unknown}} */ (/** @type {unknown} */ (firstTagBank));
                const uncompressedSize = tagBankMetadata.uncompressedSize;
                const compressedSize = tagBankMetadata.compressedSize;
                if (
                    typeof uncompressedSize === 'number' && Number.isSafeInteger(uncompressedSize) &&
                    uncompressedSize >= 0 && uncompressedSize <= INLINE_TEXT_ENTRY_MAX_BYTES &&
                    typeof compressedSize === 'number' && Number.isSafeInteger(compressedSize) &&
                    compressedSize >= 0 && compressedSize <= INLINE_TEXT_ENTRY_MAX_BYTES
                ) {
                    prefetchedTagBank = this._readFileSequence([firstTagBank], convertTag, dictionaryTitle);
                    void prefetchedTagBank.catch(() => {});
                }
            }
            if (compressedImportRunPlan !== null && !earlyPrunesArchive && fileMap.has('styles.css')) {
                const stylesFile = fileMap.get('styles.css');
                if (typeof stylesFile !== 'undefined') {
                    const stylesMetadata = /** @type {{uncompressedSize?: unknown, compressedSize?: unknown}} */ (/** @type {unknown} */ (stylesFile));
                    const uncompressedSize = stylesMetadata.uncompressedSize;
                    const compressedSize = stylesMetadata.compressedSize;
                    if (
                        typeof uncompressedSize === 'number' && Number.isSafeInteger(uncompressedSize) &&
                        uncompressedSize >= 0 && uncompressedSize <= INLINE_TEXT_ENTRY_MAX_BYTES &&
                        typeof compressedSize === 'number' && Number.isSafeInteger(compressedSize) &&
                        compressedSize >= 0 && compressedSize <= INLINE_TEXT_ENTRY_MAX_BYTES
                    ) {
                        prefetchedStyles = this._getData(stylesFile, new TextWriter());
                        void prefetchedStyles.catch(() => {});
                    }
                }
            }
            await importSession.startBulkImport(sampleSparseTermContent, useFreshLegacyContentWriter);
            if (deferredSmallSourceMediaEntries !== null && archiveContent instanceof Blob && !this._isCancelled()) {
                smallSourceMediaPreparation = startSmallSourceZipMediaWorker(
                    archiveContent,
                    deferredSmallSourceMediaEntries,
                    getCompiledTermBankWasmModule(),
                    () => this._isCancelled(),
                );
                deferredSmallSourceMediaEntries = null;
            }
            const canWriteGenerationMedia = (
                typeof dictionaryDatabase.canWriteGenerationMedia === 'function' &&
                dictionaryDatabase.canWriteGenerationMedia()
            );
            bulkImportStartedForMedia = canWriteGenerationMedia;
            if (canWriteGenerationMedia && pendingMediaGeometry !== null && stagedSourceMedia.write === null) {
                const queuedGeometry = pendingMediaGeometry;
                pendingMediaGeometry = null;
                handlePreparedMediaGeometry(queuedGeometry);
            } else {
                pendingMediaGeometry = null;
            }
            if (pendingEarlyMediaRanges.length > 0) {
                const queuedRanges = pendingEarlyMediaRanges.splice(0);
                if (canWriteGenerationMedia) {
                    for (const item of queuedRanges) {
                        forwardPreparedMediaRange(item.geometry, item.offset, item.data, item.expectedTotalBytes);
                    }
                }
            }
            if (sharedGlossaryArtifactBytes instanceof Uint8Array && sharedGlossaryArtifactBytes.byteLength > 0) {
                const tSharedGlossaryAppendStart = Date.now();
                const sharedGlossarySpan = await dictionaryDatabase.appendRawSharedGlossaryArtifact(
                    dictionaryTitle,
                    sharedGlossaryArtifactBytes,
                    useCompressedSharedGlossaryArtifact ? RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME : RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME,
                    Number.isInteger(sharedGlossaryUncompressedLength) ? /** @type {number} */ (sharedGlossaryUncompressedLength) : sharedGlossaryArtifactBytes.byteLength,
                );
                if (!useCompressedSharedGlossaryArtifact) {
                    sharedGlossaryArtifactBaseOffset = sharedGlossarySpan.offset;
                }
                sharedGlossaryArtifactAppendMs = Math.max(0, Date.now() - tSharedGlossaryAppendStart);
            }
            /** @type {Array<{path: string, mediaType: string, packedOffset?: number, packedLength?: number, compressionMethod?: number, uncompressedLength?: number, fileEntry?: ImportFileEntry}>} */
            const artifactArchiveImageFileEntries = (() => {
                if (
                    !useMediaPipeline ||
                    !(useTermArtifactFiles || usePackedTermArtifact) ||
                    termArtifactManifest?.includesMediaFiles !== true
                ) {
                    return [];
                }
                if (
                    termArtifactManifest !== null &&
                    termArtifactManifest.packedMediaEntriesComplete &&
                    termArtifactManifest.packedMediaEntries.length > 0 &&
                    (packedMediaArtifactBytes instanceof Uint8Array || packedMediaArtifactBlob instanceof Blob)
                ) {
                    return termArtifactManifest.packedMediaEntries;
                }
                return [...fileMap.entries()]
                    .map(([path, fileEntry]) => {
                        const mediaType = getImageMediaTypeFromFileName(path);
                        if (mediaType === null) {
                            return null;
                        }
                        return {path, mediaType, fileEntry};
                    })
                    .filter((value) => value !== null);
            })();
            const artifactDirectMediaImport = artifactArchiveImageFileEntries.length > 0;
            const useTermMediaRequirements = useMediaPipeline && !artifactDirectMediaImport;
            const useExternalPackedMediaStorage = (
                artifactDirectMediaImport &&
                (packedMediaArtifactBytes instanceof Uint8Array || packedMediaArtifactBlob instanceof Blob) &&
                artifactArchiveImageFileEntries.length >= 2048
            );
            this._logImport(
                `media pipeline enabled=${String(useMediaPipeline)} skipMediaImport=${String(this._skipMediaImport)} ` +
                `hasArchiveImageMediaFiles=${String(hasArchiveImageMediaFiles)} ` +
                `hasUsableArtifactMediaFiles=${String(hasUsableArtifactMediaFiles)} ` +
                `artifactDirectMediaImport=${String(artifactDirectMediaImport)} ` +
                `externalPackedMediaStorage=${String(useExternalPackedMediaStorage)}`,
            );
            const uniqueMediaPaths = useTermMediaRequirements ? new Set() : null;
            /** @type {import('dictionary-importer').DeferredMediaImportRequirement[]} */
            const deferredNoMetadataMediaRequirements = [];
            /** @type {Array<import('./term-bank-wasm-parser.js').ProjectedMediaReferences>} */
            const deferredProjectedMediaChunks = [];
            let deferredProjectedMediaPathCount = 0;

            const canWriteExternalMediaBlob = (
                typeof dictionaryDatabase.canWriteExternalMediaBlob === 'function' ?
                    dictionaryDatabase.canWriteExternalMediaBlob() :
                    typeof dictionaryDatabase.appendMediaContentBlob === 'function'
            );
            const canPackSourceMedia = (
                useTermMediaRequirements &&
                this._skipImageMetadata &&
                termArtifactManifest === null &&
                !usePackedTermArtifact &&
                !useTermArtifactFiles &&
                !fileMap.has('styles.css') &&
                fileMap.size >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT &&
                archiveContent instanceof Blob &&
                rawZipPayloadReader !== null &&
                (canWriteGenerationMedia || canWriteExternalMediaBlob)
            );
            if (canPackSourceMedia && archiveCatalog === 'dense-zip' && archiveContent instanceof Blob) {
                sourceMediaPreparation ??= startSourceZipMediaPreparation(
                    archiveContent,
                    () => this._isCancelled(),
                    forwardPreparedMediaRange,
                    fileMap instanceof DenseZipFileMap ? fileMap.exportCompactDirectory() : null,
                    canWriteExternalMediaBlob,
                    canWriteGenerationMedia,
                    canWriteGenerationMedia,
                    getCompiledTermBankWasmModule(),
                    {onGeometryReady: handlePreparedMediaGeometry, onDirectPayloadRange: forwardDirectMediaRange},
                );
                if (sourceMediaPreparation !== null) {
                    if (canWriteGenerationMedia) {
                        dictionaryDatabase.prewarmGenerationMediaImportWorker?.();
                    }
                    stagedSourceMedia.preparation = sourceMediaPreparation.result.then((prepared) => {
                        if (!canWriteGenerationMedia || prepared === null || prepared.kind === 'external' || prepared.blob === null || !acceptMediaPrefetch || this._isCancelled()) { return prepared; }
                        try {
                            if (stagedSourceMedia.failure !== null) { return prepared; }
                            if (stagedSourceMedia.write !== null) { return prepared; }
                            stagedSourceMedia.write = dictionaryDatabase.stageGenerationMediaPayload(prepared.blob, prepared.plan);
                        } catch (error) {
                            // A staging admission failure leaves the readonly
                            // result available to the ordinary one-shot writer.
                            this._logImport(toError(error).message);
                        }
                        return prepared;
                    });
                    void stagedSourceMedia.preparation.catch(() => {});
                }
            }
            /** @type {import('dictionary-importer').DeferredMediaImportRequirement[]} */
            const pendingCachedMediaPrefetch = [];
            let wroteExternalCachedMedia = false;
            const canUseExternalCachedMedia = (
                typeof dictionaryDatabase.appendMediaContentBytes === 'function' &&
                typeof dictionaryDatabase.bulkAddExternalMediaRows === 'function' &&
                typeof dictionaryDatabase.flushMediaContentImportWrites === 'function'
            );
            let pendingCachedMediaCompressedBytes = 0;
            let pendingCachedMediaUncompressedBytes = 0;
            let cachedMediaPrefetchRemainingBytes = 8 * 1024 * 1024;
            let cachedMediaPrefetchRemainingEntries = 512;
            const canPrefetchCachedArchiveImages = (
                compressedImportRunPlan !== null &&
                !this._disableTermBankWasmFastPath &&
                (!useMediaPipeline || this._usePrecomputedContentForMediaRows) &&
                enableTermEntryContentDedup &&
                effectiveTermContentStorageMode === 'raw-bytes' &&
                activeTermFiles.length >= 4 &&
                archiveContent instanceof Blob &&
                sourceMediaPreparation === null &&
                smallSourceMediaPreparation === null &&
                rawZipPayloadReader !== null
            );
            const enqueueCachedMediaPrefetchBatch = () => {
                if (pendingCachedMediaPrefetch.length === 0 || rawZipPayloadReader === null) { return; }
                const batchRequirements = pendingCachedMediaPrefetch.splice(0);
                pendingCachedMediaCompressedBytes = 0;
                pendingCachedMediaUncompressedBytes = 0;
                if (this._mainThreadTermBankWasmActive) {
                    deferredNoMetadataMediaRequirements.push(...batchRequirements);
                    return;
                }
                mediaPrefetch = mediaPrefetch.then(async () => {
                    try {
                        if (!acceptMediaPrefetch || importSession.failed || this._isCancelled()) { return; }
                        /** @type {Map<string, import('dictionary-importer').ImportFileEntry>} */
                        const filesByPath = new Map();
                        /** @type {Map<import('@zip.js/zip.js').Entry, string>} */
                        const pathByFile = new Map();
                        for (const req of batchRequirements) {
                            const path = req.source.path;
                            if (filesByPath.has(path)) { continue; }
                            const entry = fileMap.get(path);
                            if (typeof entry === 'undefined' || Reflect.has(entry, 'bytes')) {
                                deferredNoMetadataMediaRequirements.push(...batchRequirements);
                                return;
                            }
                            filesByPath.set(path, entry);
                            pathByFile.set(/** @type {import('@zip.js/zip.js').Entry} */ (entry), path);
                        }
                        const files = [...filesByPath.values()];
                        if (files.length === 0) { return; }
                        const readStart = Date.now();
                        const rawBatch = await rawZipPayloadReader.readBatch(
                            /** @type {import('@zip.js/zip.js').Entry[]} */ (files),
                            void 0,
                            () => !this._ignoreCancellation && this._isCancelled(),
                            'cached-media',
                        );
                        if (!acceptMediaPrefetch || importSession.failed || this._isCancelled()) { return; }
                        if (rawBatch === null || rawBatch.sources.length !== files.length) {
                            deferredNoMetadataMediaRequirements.push(...batchRequirements);
                            return;
                        }
                        step4TimingBreakdown.mediaZipBatchReadMs += Math.max(0, Date.now() - readStart);
                        step4TimingBreakdown.mediaZipBatchCount += rawBatch.rangeReadCount;
                        step4TimingBreakdown.mediaZipBatchEntryCount += rawBatch.sources.length;
                        step4TimingBreakdown.mediaZipBatchRangeBytes += rawBatch.rangeReadBytes;
                        const inflateStart = Date.now();
                        const inflated = await inflateCompressedZipMediaBatchWasm(rawBatch.sources);
                        if (!acceptMediaPrefetch || importSession.failed || this._isCancelled()) { return; }
                        /** @type {Map<string, Uint8Array>} */
                        const rawMediaBytesByPath = new Map();
                        /** @type {Map<string, {bytes: Uint8Array, uncompressedLength: number}>} */
                        const deflateMediaBytesByPath = new Map();
                        for (let i = 0; i < rawBatch.sources.length; ++i) {
                            const source = rawBatch.sources[i];
                            const path = pathByFile.get(/** @type {import('@zip.js/zip.js').Entry} */ (source.file));
                            if (typeof path !== 'undefined') {
                                const inflatedBytes = inflated.sources[i];
                                rawMediaBytesByPath.set(path, inflatedBytes);
                                if (
                                    this._skipImageMetadata &&
                                    source.compressionMethod === 8 &&
                                    source.bytes instanceof Uint8Array &&
                                    source.bytes.byteLength > 0 &&
                                    source.uncompressedSize === inflatedBytes.byteLength &&
                                    source.bytes.byteLength + 64 < inflatedBytes.byteLength
                                ) {
                                    deflateMediaBytesByPath.set(path, {
                                        bytes: source.bytes,
                                        uncompressedLength: inflatedBytes.byteLength,
                                    });
                                }
                            }
                        }
                        step4TimingBreakdown.mediaZipBatchInflateMs += Math.max(0, Date.now() - inflateStart);
                        step4TimingBreakdown.mediaZipBatchCompressedBytes += inflated.compressedBytes;
                        step4TimingBreakdown.mediaZipBatchUncompressedBytes += inflated.uncompressedBytes;
                        /** @type {Map<string, import('dictionary-database').MediaDataArrayBufferContent>} */
                        const mediaByPath = new Map();
                        /** @type {import('dictionary-importer').ImportRequirementContext} */
                        const context = {fileMap, media: mediaByPath, rawMediaBytesByPath};
                        for (const req of batchRequirements) {
                            const path = req.source.path;
                            const rawBytes = rawMediaBytesByPath.get(path);
                            if (
                                this._skipImageMetadata &&
                                typeof rawBytes !== 'undefined' &&
                                !mediaByPath.has(path) &&
                                !this._pendingImageMediaByPath.has(path) &&
                                !this._imageMetadataByPath.has(path)
                            ) {
                                const mediaType = getImageMediaTypeFromFileName(path);
                                if (mediaType !== null) {
                                    const content = (
                                        rawBytes.buffer instanceof ArrayBuffer &&
                                        rawBytes.byteOffset === 0 &&
                                        rawBytes.byteLength === rawBytes.buffer.byteLength
                                    ) ?
                                        rawBytes.buffer :
                                        new Uint8Array(rawBytes).buffer;
                                    const created = {
                                        dictionary: req.dictionary,
                                        path,
                                        mediaType,
                                        width: 0,
                                        height: 0,
                                        content,
                                    };
                                    this._imageMetadataByPath.set(path, {mediaType, width: 0, height: 0});
                                    mediaByPath.set(path, created);
                                    continue;
                                }
                            }
                            await this._getImageMedia(context, path, req);
                        }
                        if (!acceptMediaPrefetch || importSession.failed || this._isCancelled()) { return; }
                        if (!canPackSourceMedia && bulkImportStartedForMedia && mediaByPath.size > 0) {
                            const mediaRows = [...mediaByPath.values()];
                            const tMediaWriteStart = Date.now();
                            let batchBytes = 0;
                            for (const row of mediaRows) { batchBytes += row.content.byteLength; }
                            let wroteExternal = false;
                            if (canUseExternalCachedMedia && (wroteExternalCachedMedia || batchBytes >= 128 * 1024)) {
                                const items = mediaRows.map((item) => {
                                    const deflateEntry = deflateMediaBytesByPath.get(item.path);
                                    if (
                                        typeof deflateEntry !== 'undefined' &&
                                        item.width === 0 &&
                                        item.height === 0 &&
                                        item.content.byteLength === deflateEntry.uncompressedLength
                                    ) {
                                        return {
                                            dictionary: item.dictionary,
                                            path: item.path,
                                            mediaType: item.mediaType,
                                            width: item.width,
                                            height: item.height,
                                            bytes: deflateEntry.bytes,
                                            compressionMethod: 8,
                                            uncompressedLength: deflateEntry.uncompressedLength,
                                        };
                                    }
                                    return {
                                        dictionary: item.dictionary,
                                        path: item.path,
                                        mediaType: item.mediaType,
                                        width: item.width,
                                        height: item.height,
                                        bytes: new Uint8Array(item.content),
                                    };
                                });
                                const shouldAbortExternalWrite = () => !acceptMediaPrefetch || importSession.failed || this._isCancelled();
                                if (await this._writeExternalMediaRows(dictionaryDatabase, items, shouldAbortExternalWrite)) {
                                    wroteExternal = true;
                                    wroteExternalCachedMedia = true;
                                }
                                if (shouldAbortExternalWrite()) { return; }
                            }
                            if (!wroteExternal) {
                                if (!acceptMediaPrefetch || importSession.failed || this._isCancelled()) { return; }
                                await bulkAdd('media', mediaRows, {trackProgress: false});
                            }
                            step4TimingBreakdown.mediaWriteMs += Math.max(0, Date.now() - tMediaWriteStart);
                            counts.media.total += mediaRows.length;
                        } else {
                            prefetchedNoMetadataMedia.push(...mediaByPath.values());
                        }
                    } catch (error) {
                        mediaPrefetchFailure = importSession.recordFailure(error);
                    }
                });
            };
            const termFileProgressAllowance = bulkAddProgressAllowance * 2;
            const step4ArtifactPreloadMs = (
                packedTermArtifactPreloadMs +
                packedMediaArtifactPreloadMs +
                termArtifactPreloadMs +
                sharedGlossaryArtifactPreloadMs
            );
            let step4ArtifactReadBytesMs = 0;
            let step4ArtifactMetadataRebaseMs = 0;
            let step4ArtifactMetadataAppendMs = 0;
            const step4SharedGlossaryAppendMs = sharedGlossaryArtifactAppendMs;
            /**
             * @returns {Promise<void>}
             */
            const importArtifactArchiveMediaFiles = async () => {
                if (!artifactDirectMediaImport) {
                    return;
                }
                /** @type {import('dictionary-importer').ImportRequirementContext} */
                const context = {fileMap, media: new Map()};
                /** @type {import('dictionary-database').DatabaseTermEntry} */
                const syntheticEntry = {
                    dictionary: dictionaryTitle,
                    expression: '',
                    reading: '',
                    definitionTags: '',
                    rules: '',
                    score: 0,
                    glossary: EMPTY_TERM_GLOSSARY,
                };
                const chunkSize = Math.max(this._mediaResolutionConcurrency * 128, 512);
                const skipArtifactImageMetadata = this._skipImageMetadata || artifactArchiveImageFileEntries.length >= 4096;
                const useArtifactMediaManifestFastPath = (
                    skipArtifactImageMetadata &&
                    artifactArchiveImageFileEntries.every(({
                        packedOffset,
                        packedLength,
                        compressionMethod,
                        uncompressedLength,
                    }) => (
                        Number.isInteger(packedOffset) &&
                        Number.isInteger(packedLength) &&
                        (!preserveCompressedMedia || (Number.isInteger(compressionMethod) && Number.isInteger(uncompressedLength)))
                    ))
                );
                let packedMediaBytesForDirectImport = packedMediaArtifactBytes;
                let packedMediaBlobForDirectImport = packedMediaArtifactBlob;
                const packedMediaBaseSpan = useExternalPackedMediaStorage ?
                    (
                        packedMediaBlobForDirectImport instanceof Blob ?
                            await dictionaryDatabase.appendMediaContentBlob(packedMediaBlobForDirectImport) :
                            await dictionaryDatabase.appendMediaContentBytes(/** @type {Uint8Array} */ (packedMediaBytesForDirectImport))
                    ) :
                    null;
                if (packedMediaBaseSpan !== null) {
                    await dictionaryDatabase.flushMediaContentImportWrites();
                    if (skipArtifactImageMetadata) {
                        packedMediaBytesForDirectImport = null;
                        packedMediaBlobForDirectImport = null;
                    }
                }
                for (let i = 0; i < artifactArchiveImageFileEntries.length; i += chunkSize) {
                    const chunkEntries = artifactArchiveImageFileEntries.slice(i, i + chunkSize);
                    const tMediaResolveStart = Date.now();
                    /** @type {import('dictionary-database').MediaDataArrayBufferContent[]} */
                    let media;
                    if (useArtifactMediaManifestFastPath && packedMediaBaseSpan !== null) {
                        const tMediaResolved = Date.now();
                        const tMediaWriteStart = Date.now();
                        await dictionaryDatabase.bulkAddExternalMediaManifestRows(
                            dictionaryTitle,
                            /** @type {Array<{path: string, mediaType: string, packedOffset: number, packedLength: number, compressionMethod?: number, uncompressedLength?: number}>} */ (chunkEntries),
                            packedMediaBaseSpan.offset,
                            preserveCompressedMedia,
                        );
                        const tMediaWriteEnd = Date.now();
                        step4TimingBreakdown.mediaResolveMs += Math.max(0, tMediaResolved - tMediaResolveStart);
                        step4TimingBreakdown.mediaWriteMs += Math.max(0, tMediaWriteEnd - tMediaWriteStart);
                        counts.media.total += chunkEntries.length;
                        this._logImport(
                            `artifact media batch ${i}-${i + chunkEntries.length}/${artifactArchiveImageFileEntries.length} ` +
                            `rows=${chunkEntries.length} resolve=${tMediaResolved - tMediaResolveStart}ms ` +
                            `write=${tMediaWriteEnd - tMediaWriteStart}ms`,
                        );
                        continue;
                    } else if (useArtifactMediaManifestFastPath) {
                        media = [];
                        media.length = chunkEntries.length;
                        for (let j = 0, jj = chunkEntries.length; j < jj; ++j) {
                            const {path, mediaType, packedOffset, packedLength, compressionMethod, uncompressedLength} = chunkEntries[j];
                            const start = /** @type {number} */ (packedOffset);
                            const end = start + /** @type {number} */ (packedLength);
                            const bytes = /** @type {Uint8Array} */ (packedMediaBytesForDirectImport).subarray(start, end);
                            const content = (
                                bytes.byteOffset === 0 &&
                                bytes.byteLength === bytes.buffer.byteLength
                            ) ?
                                bytes.buffer :
                                bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                            media[j] = {
                                dictionary: dictionaryTitle,
                                path,
                                mediaType,
                                width: 0,
                                height: 0,
                                content,
                                contentOffset: 0,
                                contentLength: /** @type {number} */ (packedLength),
                                contentCompressionMethod: preserveCompressedMedia ? /** @type {number} */ (compressionMethod) : ZIP_COMPRESSION_METHOD_STORE,
                                contentUncompressedLength: preserveCompressedMedia ? /** @type {number} */ (uncompressedLength) : /** @type {number} */ (packedLength),
                            };
                        }
                    } else {
                        await this._runWithConcurrencyLimit(chunkEntries, this._mediaResolutionConcurrency, async ({path, mediaType, packedOffset, packedLength, compressionMethod, uncompressedLength, fileEntry}) => {
                            if (
                                !skipArtifactImageMetadata &&
                                !(
                                    Number.isInteger(packedOffset) &&
                                    Number.isInteger(packedLength) &&
                                    (
                                        !preserveCompressedMedia ||
                                        (Number.isInteger(compressionMethod) && Number.isInteger(uncompressedLength))
                                    )
                                )
                            ) {
                                await this._getImageMedia(context, path, syntheticEntry);
                                return;
                            }
                            if (context.media.has(path)) {
                                return;
                            }
                            /** @type {ArrayBuffer} */
                            let content;
                            let width = 0;
                            let height = 0;
                            let contentOffset = 0;
                            let contentLength = 0;
                            let contentCompressionMethod = ZIP_COMPRESSION_METHOD_STORE;
                            let contentUncompressedLength = 0;
                            if (
                                packedMediaBaseSpan !== null &&
                                Number.isInteger(packedOffset) &&
                                Number.isInteger(packedLength)
                            ) {
                                content = EMPTY_ARRAY_BUFFER;
                                contentOffset = packedMediaBaseSpan.offset + /** @type {number} */ (packedOffset);
                                contentLength = /** @type {number} */ (packedLength);
                                if (preserveCompressedMedia) {
                                    contentCompressionMethod = Number.isInteger(compressionMethod) ? /** @type {number} */ (compressionMethod) : ZIP_COMPRESSION_METHOD_STORE;
                                    contentUncompressedLength = Number.isInteger(uncompressedLength) ? /** @type {number} */ (uncompressedLength) : contentLength;
                                }
                            } else if (
                                packedMediaBytesForDirectImport instanceof Uint8Array &&
                                Number.isInteger(packedOffset) &&
                                Number.isInteger(packedLength)
                            ) {
                                const start = /** @type {number} */ (packedOffset);
                                const end = start + /** @type {number} */ (packedLength);
                                const bytes = packedMediaBytesForDirectImport.subarray(start, end);
                                content = (
                                    bytes.byteOffset === 0 &&
                                    bytes.byteLength === bytes.buffer.byteLength
                                ) ?
                                    bytes.buffer :
                                    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                                if (preserveCompressedMedia) {
                                    contentLength = bytes.byteLength;
                                    contentCompressionMethod = Number.isInteger(compressionMethod) ? /** @type {number} */ (compressionMethod) : ZIP_COMPRESSION_METHOD_STORE;
                                    contentUncompressedLength = Number.isInteger(uncompressedLength) ? /** @type {number} */ (uncompressedLength) : bytes.byteLength;
                                }
                            } else {
                                const file = fileEntry ?? fileMap.get(path);
                                if (typeof file === 'undefined') {
                                    throw new Error(`Could not find image at path ${JSON.stringify(path)} in ${dictionaryTitle}`);
                                }
                                const bytes = await this._getData(file, new Uint8ArrayWriter());
                                content = (
                                    bytes.byteOffset === 0 &&
                                    bytes.byteLength === bytes.buffer.byteLength
                                ) ?
                                    bytes.buffer :
                                    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                            }
                            if (!skipArtifactImageMetadata) {
                                try {
                                    let metadataContent = content;
                                    if (
                                        packedMediaBaseSpan !== null &&
                                        contentCompressionMethod === ZIP_COMPRESSION_METHOD_STORE &&
                                        packedMediaBytesForDirectImport instanceof Uint8Array &&
                                        Number.isInteger(packedOffset) &&
                                        Number.isInteger(packedLength)
                                    ) {
                                        const offset = /** @type {number} */ (packedOffset);
                                        const length = /** @type {number} */ (packedLength);
                                        metadataContent = packedMediaBytesForDirectImport.slice(offset, offset + length).buffer;
                                    } else if (preserveCompressedMedia && contentCompressionMethod !== ZIP_COMPRESSION_METHOD_STORE) {
                                        const metadataFile = fileEntry ?? fileMap.get(path);
                                        if (typeof metadataFile === 'undefined') {
                                            throw new Error(`Could not find image metadata source at path ${JSON.stringify(path)} in ${dictionaryTitle}`);
                                        }
                                        const metadataBytes = await this._getData(metadataFile, new Uint8ArrayWriter());
                                        metadataContent = (
                                            metadataBytes.byteOffset === 0 &&
                                            metadataBytes.byteLength === metadataBytes.buffer.byteLength
                                        ) ?
                                            metadataBytes.buffer :
                                            metadataBytes.buffer.slice(metadataBytes.byteOffset, metadataBytes.byteOffset + metadataBytes.byteLength);
                                    }
                                    ({width, height} = await this._mediaLoader.getImageDetails(metadataContent, mediaType));
                                } catch (_) {
                                    width = 0;
                                    height = 0;
                                }
                            }
                            if (!skipArtifactImageMetadata) {
                                this._imageMetadataByPath.set(path, {mediaType, width, height});
                            }
                            context.media.set(path, {
                                dictionary: dictionaryTitle,
                                path,
                                mediaType,
                                width,
                                height,
                                content,
                                contentOffset,
                                contentLength,
                                contentCompressionMethod,
                                contentUncompressedLength,
                            });
                        });
                        media = [...context.media.values()];
                        context.media.clear();
                    }
                    const tMediaResolved = Date.now();
                    const tMediaWriteStart = Date.now();
                    await (useExternalPackedMediaStorage ?
                        dictionaryDatabase.bulkAddExternalMediaRows(media) :
                        bulkAdd('media', media, {trackProgress: false}));
                    const tMediaWriteEnd = Date.now();
                    step4TimingBreakdown.mediaResolveMs += Math.max(0, tMediaResolved - tMediaResolveStart);
                    step4TimingBreakdown.mediaWriteMs += Math.max(0, tMediaWriteEnd - tMediaWriteStart);
                    counts.media.total += media.length;
                    this._logImport(
                        `artifact media batch ${i}-${i + chunkEntries.length}/${artifactArchiveImageFileEntries.length} ` +
                        `rows=${media.length} resolve=${tMediaResolved - tMediaResolveStart}ms ` +
                        `write=${tMediaWriteEnd - tMediaWriteStart}ms`,
                    );
                }
            };
                /**
                 * @param {number} startIndex
                 * @param {number} processedRows
                 * @param {number} totalRows
                 * @param {boolean} [finalize]
                 * @param {number} [progressAllowance]
                 */
            const updateStreamedTermFileProgress = (startIndex, processedRows, totalRows, finalize = false, progressAllowance = termFileProgressAllowance) => {
                const normalizedTotalRows = Number.isFinite(totalRows) ? Math.max(1, Math.trunc(totalRows)) : 1;
                const normalizedProcessedRows = finalize ?
                    normalizedTotalRows :
                    (Number.isFinite(processedRows) ? Math.max(0, Math.min(normalizedTotalRows, Math.trunc(processedRows))) : 0);
                const target = Math.max(
                    this._progressData.index,
                    startIndex + Math.floor((normalizedProcessedRows / normalizedTotalRows) * progressAllowance),
                );
                const upperBound = Math.min(this._progressData.count, startIndex + progressAllowance);
                const clampedTarget = Math.min(target, upperBound);
                if (clampedTarget > this._progressData.index) {
                    this._progressData.index = clampedTarget;
                    this._progress();
                }
            };
                /**
                 * @param {{filename: string}} termFile
                 * @param {import('dictionary-database').DatabaseTermEntry[]|DirectTermChunk} termChunk
                 * @param {import('dictionary-importer').ImportRequirement[]|null} requirements
                 * @param {{processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}|null} streamedProgress
                 * @param {number} streamedProgressStartIndex
                 * @param {number} [streamedProgressAllowance]
                 * @returns {Promise<Record<string, number>>}
                 */
            const processTermChunk = async (termFile, termChunk, requirements, streamedProgress = null, streamedProgressStartIndex = 0, streamedProgressAllowance = termFileProgressAllowance) => {
                if (mediaPrefetchFailure !== null) { throw toError(mediaPrefetchFailure); }
                const trackProgress = streamedProgress === null;
                /** @type {DirectTermChunk|null} */
                const directArtifactChunk = Array.isArray(termChunk) ? null : termChunk;
                /** @type {import('dictionary-database').DatabaseTermEntry[]} */
                const termList = Array.isArray(termChunk) ? termChunk : [];
                const importMetrics = createTermImportMetrics();
                if (useTermMediaRequirements && requirements !== null && uniqueMediaPaths !== null) {
                    const tMediaResolveStart = Date.now();
                    const tResolveNew = tMediaResolveStart;
                    // Let the speculative packer handle images it already reads.
                    // Drain reusable archive bytes after term sinks release borrowed views.
                    const deferArchiveImages = sourceMediaPreparation !== null || smallSourceMediaPreparation !== null || rawZipPayloadReader?.supportsCachedBatchReads() === true;
                    const denseFileMap = (
                        this._skipImageMetadata &&
                        deferArchiveImages &&
                        !canPrefetchCachedArchiveImages &&
                        fileMap instanceof DenseZipFileMap
                    ) ?
                        fileMap :
                        null;
                    /** @type {import('dictionary-importer').ImportRequirement[]} */
                    const alreadyAddedRequirements = [];
                    /** @type {import('dictionary-importer').ImportRequirement[]} */
                    const notAddedRequirements = [];
                    for (const requirement of requirements) {
                        const mediaPath = requirement.source.path;
                        if (uniqueMediaPaths.has(mediaPath)) {
                            if (!this._skipImageMetadata || requirement.type !== 'image-reference') {
                                alreadyAddedRequirements.push(requirement);
                            }
                            continue;
                        }
                        uniqueMediaPaths.add(mediaPath);
                        if (
                            denseFileMap !== null &&
                            requirement.type === 'image-reference' &&
                            denseFileMap.hasUnmaterializedEntry(mediaPath) &&
                            getImageMediaTypeFromFileName(mediaPath) !== null
                        ) {
                            deferredNoMetadataMediaRequirements.push(this._createDeferredMediaRequirement(requirement));
                            continue;
                        }
                        notAddedRequirements.push(requirement);
                    }

                    /** @type {import('dictionary-database').MediaDataArrayBufferContent[]} */
                    let media = [];
                    if (notAddedRequirements.length > 0) {
                        if (this._skipImageMetadata) {
                            for (const requirement of notAddedRequirements) {
                                if (requirement.type !== 'image-reference') {
                                    this._assignRequirementNoMetadata(requirement);
                                }
                            }
                            /** @type {import('dictionary-importer').ImportRequirement[]} */
                            const prefetchRequirements = [];
                            for (const requirement of notAddedRequirements) {
                                if (mediaPrefetchRemainingEntries === 0 && !deferArchiveImages) {
                                    deferredNoMetadataMediaRequirements.push(this._createDeferredMediaRequirement(requirement));
                                    continue;
                                }
                                /* eslint-disable @stylistic/semi */
                                // Prepared media owns its own checked catalog. Keep
                                // unopened image entries compact in this owner until
                                // a real payload fallback needs their metadata.
                                if (
                                    deferArchiveImages &&
                                    !canPrefetchCachedArchiveImages &&
                                    (requirement.type === 'image' || requirement.type === 'structured-content-image' || requirement.type === 'image-reference') &&
                                    fileMap instanceof DenseZipFileMap &&
                                    fileMap.hasUnmaterializedEntry(requirement.source.path) &&
                                    getImageMediaTypeFromFileName(requirement.source.path) !== null
                                ) {
                                    deferredNoMetadataMediaRequirements.push(this._createDeferredMediaRequirement(requirement))
                                    continue
                                }
                                /* eslint-enable @stylistic/semi */
                                const file = fileMap.get(requirement.source.path);
                                if (
                                    deferArchiveImages &&
                                    (requirement.type === 'image' || requirement.type === 'structured-content-image' || requirement.type === 'image-reference') &&
                                    typeof file !== 'undefined' && !Reflect.has(file, 'bytes') &&
                                    getImageMediaTypeFromFileName(requirement.source.path) !== null
                                ) {
                                    const deferred = this._createDeferredMediaRequirement(requirement);
                                    const uncomp = /** @type {unknown} */ (Reflect.get(file, 'uncompressedSize'));
                                    const comp = /** @type {unknown} */ (Reflect.get(file, 'compressedSize'));
                                    if (
                                        canPrefetchCachedArchiveImages &&
                                        cachedMediaPrefetchRemainingEntries > 0 &&
                                        !this._imageMetadataByPath.has(requirement.source.path) &&
                                        !this._pendingImageMediaByPath.has(requirement.source.path) &&
                                        typeof uncomp === 'number' && Number.isSafeInteger(uncomp) && uncomp >= 0 && uncomp <= 4 * 1024 * 1024 && uncomp <= cachedMediaPrefetchRemainingBytes &&
                                        typeof comp === 'number' && Number.isSafeInteger(comp) && comp >= 0 && comp <= 4 * 1024 * 1024
                                    ) {
                                        if (
                                            pendingCachedMediaPrefetch.length > 0 &&
                                            (pendingCachedMediaCompressedBytes + comp > 4 * 1024 * 1024 ||
                                            pendingCachedMediaUncompressedBytes + uncomp > 4 * 1024 * 1024)
                                        ) {
                                            enqueueCachedMediaPrefetchBatch();
                                        }
                                        cachedMediaPrefetchRemainingBytes -= uncomp;
                                        --cachedMediaPrefetchRemainingEntries;
                                        pendingCachedMediaCompressedBytes += comp;
                                        pendingCachedMediaUncompressedBytes += uncomp;
                                        pendingCachedMediaPrefetch.push(deferred);
                                    } else {
                                        deferredNoMetadataMediaRequirements.push(deferred);
                                    }
                                    continue;
                                }
                                const size = /** @type {unknown} */ (typeof file === 'undefined' ? void 0 : Reflect.get(file, 'uncompressedSize'));
                                if (
                                    typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 ||
                                    size > mediaPrefetchRemainingBytes || mediaPrefetchRemainingEntries === 0
                                ) {
                                    deferredNoMetadataMediaRequirements.push(this._createDeferredMediaRequirement(requirement));
                                    continue;
                                }
                                mediaPrefetchRemainingBytes -= size;
                                --mediaPrefetchRemainingEntries;
                                prefetchRequirements.push(requirement);
                            }
                            if (pendingCachedMediaPrefetch.length >= 64) {
                                enqueueCachedMediaPrefetchBatch();
                            }
                            if (prefetchRequirements.length > 0) {
                                mediaPrefetch = mediaPrefetch.then(async () => {
                                    try {
                                        if (!acceptMediaPrefetch || importSession.failed || this._isCancelled()) { return; }
                                        const result = await this._resolveAsyncRequirements(prefetchRequirements, fileMap);
                                        prefetchedNoMetadataMedia.push(...result.media);
                                    } catch (error) {
                                        mediaPrefetchFailure = importSession.recordFailure(error);
                                    }
                                });
                            }
                        } else {
                            ({media} = await this._resolveAsyncRequirements(notAddedRequirements, fileMap));
                        }
                    }
                    // Resolve first references before duplicates so their payloads
                    // remain in the media batch and repeated targets use the cache.
                    const tResolveExisting = Date.now();
                    if (alreadyAddedRequirements.length > 0) {
                        if (this._skipImageMetadata) {
                            for (const requirement of alreadyAddedRequirements) {
                                this._assignRequirementNoMetadata(requirement);
                            }
                        } else {
                            /** @type {import('dictionary-importer').ImportRequirement[]} */
                            const unresolvedRequirements = [];
                            for (const requirement of alreadyAddedRequirements) {
                                if (!this._tryResolveRequirementFromCachedImageMetadata(requirement)) {
                                    unresolvedRequirements.push(requirement);
                                }
                            }
                            if (unresolvedRequirements.length > 0) {
                                await this._resolveAsyncRequirements(unresolvedRequirements, fileMap);
                            }
                        }
                    }
                    const tResolved = Date.now();
                    importMetrics.mediaResolveMs += Math.max(0, tResolved - tMediaResolveStart);
                    step4TimingBreakdown.mediaResolveMs += importMetrics.mediaResolveMs;
                    this._logImport(
                        `term file ${termFile.filename}: resolve existing=${alreadyAddedRequirements.length} ` +
                        `${tResolved - tResolveExisting}ms new=${notAddedRequirements.length} ` +
                        `${tResolveExisting - tResolveNew}ms`,
                    );
                    this._logImport(`term file ${termFile.filename}: requirements=${requirements.length} newMedia=${media.length}`);
                    if (media.length > 0 || trackProgress) {
                        const tMediaWriteStart = Date.now();
                        await bulkAdd('media', media, {trackProgress});
                        const tMediaWriteEnd = Date.now();
                        importMetrics.mediaWriteMs += Math.max(0, tMediaWriteEnd - tMediaWriteStart);
                        step4TimingBreakdown.mediaWriteMs += importMetrics.mediaWriteMs;
                        counts.media.total += media.length;
                        this._logImport(`term file ${termFile.filename}: media write rows=${media.length} elapsed=${tMediaWriteEnd - tMediaWriteStart}ms`);
                    }

                    if (trackProgress) { this._progress(); }
                    media = [];
                }

                if (useTermMediaRequirements && directArtifactChunk === null) {
                    const tSerializationStart = Date.now();
                    this._prepareTermImportSerialization(termList, enableTermEntryContentDedup);
                    importMetrics.serializationMs += Math.max(0, Date.now() - tSerializationStart);
                    step4TimingBreakdown.termSerializationMs += importMetrics.serializationMs;
                }
                const tTermsWriteStart = Date.now();
                await (directArtifactChunk !== null ?
                    dictionaryDatabase.bulkAddArtifactTermsChunk(directArtifactChunk) :
                    bulkAdd('terms', termList, {trackProgress}));
                const tTermsWriteEnd = Date.now();
                importMetrics.bulkAddTermsMs += Math.max(0, tTermsWriteEnd - tTermsWriteStart);
                if (directArtifactChunk !== null) {
                    directArtifactChunk.expressionBytesList = [];
                    directArtifactChunk.readingBytesList = [];
                    directArtifactChunk.readingEqualsExpressionList = new Uint8Array(0);
                    directArtifactChunk.scoreList = new Int32Array(0);
                    directArtifactChunk.sequenceList = new Int32Array(0);
                    directArtifactChunk.contentBytesList = [];
                    directArtifactChunk.contentHash1List = new Uint32Array(0);
                    directArtifactChunk.contentHash2List = new Uint32Array(0);
                    directArtifactChunk.contentBytesBuffer = new Uint8Array(0);
                    directArtifactChunk.contentBytesBaseOffset = 0;
                    directArtifactChunk.contentMetaList = new Uint32Array(0);
                    Reflect.deleteProperty(directArtifactChunk, 'precompressedTermContent');
                    if (Array.isArray(directArtifactChunk.contentDictNameList)) {
                        directArtifactChunk.contentDictNameList.length = 0;
                    }
                    directArtifactChunk.termRecordPreinternedPlan = null;
                }
                const bulkAddTermsMetrics = dictionaryDatabase.getLastBulkAddTermsMetrics();
                if (bulkAddTermsMetrics !== null) {
                    addTermImportMetrics(importMetrics, bulkAddTermsMetrics);
                }
                step4TimingBreakdown.bulkAddTermsMs += importMetrics.bulkAddTermsMs;
                const rowCount = directArtifactChunk?.rowCount ?? termList.length;
                counts.terms.total += rowCount;
                this._logImport(`term file ${termFile.filename}: terms write rows=${rowCount} elapsed=${tTermsWriteEnd - tTermsWriteStart}ms`);

                if (trackProgress) {
                    this._progress();
                } else if (streamedProgress !== null) {
                    updateStreamedTermFileProgress(streamedProgressStartIndex, streamedProgress.processedRows, streamedProgress.totalRows, false, streamedProgressAllowance);
                }
                return importMetrics;
            };
            await importArtifactArchiveMediaFiles();
            if (useExternalPackedMediaStorage && this._skipImageMetadata) {
                packedMediaArtifactBytes = null;
                packedMediaArtifactBlob = null;
            }
            let importWideSourceRunEnabled = true;
            let prefetchedTagBankFlushed = false;
            const flushPrefetchedTagBankWhileParsing = (
                tagFiles.length === 1 &&
                prefetchedTagBank !== null &&
                termMetaFiles.length === 0 &&
                kanjiFiles.length === 0 &&
                kanjiMetaFiles.length === 0
            ) ?
                async () => {
                    if (prefetchedTagBankFlushed || prefetchedTagBank === null || this._isCancelled()) { return; }
                    const tTagFile = Date.now();
                    let tagList;
                    try {
                        tagList = await prefetchedTagBank;
                    } catch (_) {
                        return;
                    }
                    step4TimingBreakdown.tagReadMs += Math.max(0, Date.now() - tTagFile);
                    if (prefetchedTagBankFlushed || this._isCancelled()) { return; }
                    const tTagWriteStart = Date.now();
                    await bulkAdd('tagMeta', tagList, {trackProgress: false});
                    step4TimingBreakdown.bulkAddTagsMetaMs += Math.max(0, Date.now() - tTagWriteStart);
                    counts.tagMeta.total += tagList.length;
                    prefetchedTagBankFlushed = true;
                } :
                null;
            for (let termFileIndex = 0; termFileIndex < activeTermFiles.length; ++termFileIndex) {
                const termFile = activeTermFiles[termFileIndex];
                const tTermFile = Date.now();
                const streamedProgressStartIndex = this._progressData.index;
                let streamedImportCompleted = false;
                let streamedFastPathChunkCount = 0;
                let termParseAlreadyAccounted = false;
                let streamChunkWorkMs = 0;
                const artifactMetrics = createTermImportMetrics();
                let artifactMetadataRebaseMs = 0;
                let streamedProgressAllowance = termFileProgressAllowance;
                let streamedTermFileLabel = termFile.filename;
                let sourceArchiveReadMs = 0;
                const tFastParseStart = Date.now();
                if ((useTermArtifactFiles || usePackedTermArtifact) && /\.mbtb$/i.test(termFile.filename)) {
                    const termArtifactFileEntry = /** @type {import('@zip.js/zip.js').Entry|undefined} */ (
                        termFile instanceof Object && 'getData' in termFile ? termFile : void 0
                    );
                    const tArtifactParseStart = Date.now();
                    const packedTermBankMeta = termArtifactManifest?.termBanksByArtifact.get(termFile.filename) ?? null;
                    if (this._streamTermArtifactChunks) {
                        /**
                         * @param {import('dictionary-database').DatabaseTermEntry[]} termListChunk
                         * @param {import('dictionary-importer').ImportRequirement[]|null} requirementsChunk
                         * @param {{processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}} streamProgress
                         * @returns {Promise<void>}
                         */
                        const directArtifactChunkImport = !useTermMediaRequirements;
                        /**
                         * @param {import('dictionary-database').DatabaseTermEntry[]|{dictionary: string, rowCount: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[], scoreList: number[], sequenceList: (number|undefined)[], contentBytesList: Uint8Array[], contentHash1List: number[], contentHash2List: number[], contentDictNameList: (string|null)[], uniformContentDictName?: string|null, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}} termListChunk
                         * @param {import('dictionary-importer').ImportRequirement[]|null} requirementsChunk
                         * @param {{processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}} streamProgress
                         * @returns {Promise<void>}
                         */
                        const onArtifactChunk = async (termListChunk, requirementsChunk, streamProgress) => {
                            const tChunkWorkStart = Date.now();
                            const chunkMetrics = await processTermChunk(termFile, termListChunk, requirementsChunk, streamProgress, streamedProgressStartIndex);
                            addTermImportMetrics(artifactMetrics, chunkMetrics);
                            step4ArtifactMetadataAppendMs += chunkMetrics.contentAppendMs;
                            streamChunkWorkMs += Math.max(0, Date.now() - tChunkWorkStart);
                            if (Array.isArray(termListChunk)) {
                                termListChunk.length = 0;
                            }
                        };
                        if (packedTermArtifactBytes !== null && packedTermBankMeta !== null) {
                            const packedSlice = packedTermArtifactBytes.subarray(
                                packedTermBankMeta.packedOffset,
                                packedTermBankMeta.packedOffset + packedTermBankMeta.packedLength,
                            );
                            await this._decodeTermBankArtifactBytes(packedSlice, termFile.filename, dictionaryTitle, prefixWildcardsSupported, effectiveTermContentStorageMode, onArtifactChunk, 0, sharedGlossaryArtifactBaseOffset, directArtifactChunkImport, totalArtifactTermRows, termArtifactManifest?.termContentMode ?? null);
                        } else if (preloadedTermArtifactBytes !== null) {
                            const preloadedBytes = preloadedTermArtifactBytes.get(termFile.filename);
                            if (typeof preloadedBytes === 'undefined') {
                                throw new Error(`Missing preloaded term artifact bytes for '${termFile.filename}'`);
                            }
                            await this._decodeTermBankArtifactBytes(preloadedBytes, termFile.filename, dictionaryTitle, prefixWildcardsSupported, effectiveTermContentStorageMode, onArtifactChunk, 0, sharedGlossaryArtifactBaseOffset, directArtifactChunkImport, totalArtifactTermRows, termArtifactManifest?.termContentMode ?? null);
                        } else {
                            if (typeof termArtifactFileEntry === 'undefined') {
                                throw new Error(`Missing zip entry for term artifact '${termFile.filename}'`);
                            }
                            await this._readTermBankArtifactFile(
                                termArtifactFileEntry,
                                dictionaryTitle,
                                prefixWildcardsSupported,
                                effectiveTermContentStorageMode,
                                onArtifactChunk,
                                sharedGlossaryArtifactBaseOffset,
                                directArtifactChunkImport,
                                totalArtifactTermRows,
                                termArtifactManifest?.termContentMode ?? null,
                            );
                        }
                        const totalArtifactReadMs = Math.max(0, Date.now() - tArtifactParseStart);
                        lastArtifactTermBankReadProfile = this._lastArtifactTermBankReadProfile ?? null;
                        if (lastArtifactTermBankReadProfile !== null) {
                            step4ArtifactReadBytesMs += Math.max(0, lastArtifactTermBankReadProfile.readBytesMs ?? 0);
                            step4ArtifactMetadataRebaseMs += Math.max(0, lastArtifactTermBankReadProfile.metadataRebaseMs ?? 0);
                            artifactMetadataRebaseMs += Math.max(0, lastArtifactTermBankReadProfile.metadataRebaseMs ?? 0);
                        }
                        step4TimingBreakdown.termParseMs += Math.max(0, totalArtifactReadMs - streamChunkWorkMs);
                        termParseAlreadyAccounted = true;
                    } else {
                        let termReadResult;
                        if (packedTermArtifactBytes !== null && packedTermBankMeta !== null) {
                            const packedSlice = packedTermArtifactBytes.subarray(
                                packedTermBankMeta.packedOffset,
                                packedTermBankMeta.packedOffset + packedTermBankMeta.packedLength,
                            );
                            termReadResult = await this._decodeTermBankArtifactBytes(packedSlice, termFile.filename, dictionaryTitle, prefixWildcardsSupported, effectiveTermContentStorageMode, void 0, 0, sharedGlossaryArtifactBaseOffset, false, totalArtifactTermRows, termArtifactManifest?.termContentMode ?? null);
                        } else if (preloadedTermArtifactBytes !== null) {
                            const preloadedBytes = preloadedTermArtifactBytes.get(termFile.filename);
                            if (typeof preloadedBytes === 'undefined') {
                                throw new Error(`Missing preloaded term artifact bytes for '${termFile.filename}'`);
                            }
                            termReadResult = await this._decodeTermBankArtifactBytes(preloadedBytes, termFile.filename, dictionaryTitle, prefixWildcardsSupported, effectiveTermContentStorageMode, void 0, 0, sharedGlossaryArtifactBaseOffset, false, totalArtifactTermRows, termArtifactManifest?.termContentMode ?? null);
                        } else {
                            if (typeof termArtifactFileEntry === 'undefined') {
                                throw new Error(`Missing zip entry for term artifact '${termFile.filename}'`);
                            }
                            termReadResult = await this._readTermBankArtifactFile(
                                termArtifactFileEntry,
                                dictionaryTitle,
                                prefixWildcardsSupported,
                                effectiveTermContentStorageMode,
                                void 0,
                                sharedGlossaryArtifactBaseOffset,
                                false,
                                totalArtifactTermRows,
                                termArtifactManifest?.termContentMode ?? null,
                            );
                        }
                        lastArtifactTermBankReadProfile = this._lastArtifactTermBankReadProfile ?? null;
                        if (lastArtifactTermBankReadProfile !== null) {
                            step4ArtifactReadBytesMs += Math.max(0, lastArtifactTermBankReadProfile.readBytesMs ?? 0);
                            step4ArtifactMetadataRebaseMs += Math.max(0, lastArtifactTermBankReadProfile.metadataRebaseMs ?? 0);
                            artifactMetadataRebaseMs += Math.max(0, lastArtifactTermBankReadProfile.metadataRebaseMs ?? 0);
                        }
                        step4TimingBreakdown.termParseMs += Math.max(0, Date.now() - tArtifactParseStart);
                        termParseAlreadyAccounted = true;
                        const chunkMetrics = await processTermChunk(termFile, termReadResult.termList, termReadResult.requirements);
                        addTermImportMetrics(artifactMetrics, chunkMetrics);
                        step4ArtifactMetadataAppendMs += chunkMetrics.contentAppendMs;
                    }
                    streamedImportCompleted = true;
                } else if (version === 3 && !this._disableTermBankWasmFastPath) {
                    try {
                        const termFileEntry = /** @type {import('@zip.js/zip.js').Entry} */ (termFile);
                        // Constrained devices use the same compressed parser, but only
                        // for one bounded source batch at a time. Re-plan after each
                        // batch is released; never pin an import-wide low-memory slab.
                        const compressedSourcePlan = importWideSourceRunEnabled ?
                            (termFileIndex === 0 ? compressedImportRunPlan : termBankSourcePipeline.createCompressedImportRunPlan(termFileIndex)) :
                            null;
                        const importRunPlan = importWideSourceRunEnabled ?
                            compressedSourcePlan ?? (termFileIndex === 0 ? uncompressedImportRunPlan : null) ?? termBankSourcePipeline.createImportRunPlan(termFileIndex) :
                            null;
                        const usedImportWideSourceRun = importRunPlan !== null;
                        let sourceTermFileBatch = importRunPlan?.files ?? (termBankSourcePipeline.canPrefetch(termFile) ? termBankSourcePipeline.getBatch(termFileIndex) : []);
                        let tSourceArchiveReadStart = Date.now();
                        let preloadedTermFileBytes = importRunPlan === null ?
                            (termBankSourcePipeline.canPrefetch(termFile) ? await termBankSourcePipeline.readBatch(sourceTermFileBatch, () => this._throwIfCancelled()) : null) :
                            {
                                loaders: importRunPlan.loaders,
                                estimatedByteLengths: importRunPlan.estimatedByteLengths,
                                compressed: importRunPlan === compressedSourcePlan,
                                ...(importRunPlan === compressedSourcePlan && compressedSourcePlan?.directBlobSource ? {directBlobSource: compressedSourcePlan.directBlobSource} : {}),
                            };
                        sourceArchiveReadMs += Math.max(0, Date.now() - tSourceArchiveReadStart);
                        if (preloadedTermFileBytes === null) {
                            sourceTermFileBatch = [termFile];
                            tSourceArchiveReadStart = Date.now();
                            preloadedTermFileBytes = termBankSourcePipeline.canPrefetch(termFile) ? await termBankSourcePipeline.read(termFile, () => this._throwIfCancelled()) : null;
                            sourceArchiveReadMs += Math.max(0, Date.now() - tSourceArchiveReadStart);
                        }
                        const sourceTermFileBatchCount = Math.max(1, sourceTermFileBatch.length);
                        const sourceTermFileProgressAllowance = termFileProgressAllowance * sourceTermFileBatchCount;
                        const sourceTermFileLabel = sourceTermFileBatchCount > 1 ?
                            `${sourceTermFileBatch[0].filename}..${sourceTermFileBatch[sourceTermFileBatchCount - 1].filename}` :
                            termFile.filename;
                        const sourceTermFileForProcessing = sourceTermFileBatchCount > 1 ? {filename: sourceTermFileLabel} : termFile;
                        streamedProgressAllowance = sourceTermFileProgressAllowance;
                        streamedTermFileLabel = sourceTermFileLabel;
                        if (!usedImportWideSourceRun) {
                            termBankSourcePipeline.prefetchNext(termFileIndex + sourceTermFileBatchCount);
                        }
                        if (importRunPlan !== null) {
                            registerFinalParallelTermBankSourceRun(importRunPlan, activeTermFiles, termFileIndex);
                        }
                        const canDeferProjectedMedia = (
                            canPackSourceMedia &&
                            sourceMediaPreparation !== null &&
                            this._skipImageMetadata &&
                            !canPrefetchCachedArchiveImages &&
                            fileMap instanceof DenseZipFileMap
                        );
                        await this._readTermBankFileFast(
                            sourceTermFileBatchCount > 1 ? /** @type {import('@zip.js/zip.js').Entry} */ (/** @type {unknown} */ (sourceTermFileForProcessing)) : termFileEntry,
                            version,
                            dictionaryTitle,
                            prefixWildcardsSupported,
                            useTermMediaRequirements,
                            enableTermEntryContentDedup,
                            termContentStorageMode,
                            async (termListChunk, requirementsChunk, streamProgress, deferredProjectedMedia = null) => {
                                ++streamedFastPathChunkCount;
                                if (deferredProjectedMedia !== null) {
                                    deferredProjectedMediaChunks.push(deferredProjectedMedia);
                                    deferredProjectedMediaPathCount += deferredProjectedMedia.paths.length;
                                    if (incrementalMediaRestrictor !== null) {
                                        while (incrementalMediaRestrictorChunkCursor < deferredProjectedMediaChunks.length) {
                                            incrementalMediaRestrictor.addPaths(deferredProjectedMediaChunks[incrementalMediaRestrictorChunkCursor++].paths);
                                        }
                                    }
                                }
                                const tChunkWorkStart = Date.now();
                                const chunkMetrics = await processTermChunk(sourceTermFileForProcessing, termListChunk, requirementsChunk, streamProgress, streamedProgressStartIndex, sourceTermFileProgressAllowance);
                                addTermImportMetrics(artifactMetrics, chunkMetrics);
                                streamChunkWorkMs += Math.max(0, Date.now() - tChunkWorkStart);
                                termListChunk.length = 0;
                                if (requirementsChunk !== null) {
                                    requirementsChunk.length = 0;
                                }
                                await eventLoopYielder.yield();
                            },
                            preloadedTermFileBytes,
                            sourceTermFileBatchCount > 1 ? SOURCE_TERM_BANK_BATCH_WASM_ROW_CHUNK_SIZE : null,
                            allowNativeImageProjection,
                            () => dictionaryDatabase.canUseGroupLocalPrecompressedContent?.() === true,
                            flushPrefetchedTagBankWhileParsing,
                            canDeferProjectedMedia,
                            sourceMediaPreparation !== null ? () => { sourceMediaPreparation?.boost?.(); } : null,
                        );
                        termBankSourcePipeline.releaseBatch(sourceTermFileBatch);
                        lastFastTermBankReadProfile = this._lastFastTermBankReadProfile ?? null;
                        const parallelSourceReadWallMs = lastFastTermBankReadProfile?.parserProfile?.parallelSourceReadWallMs;
                        if (typeof parallelSourceReadWallMs === 'number' && Number.isFinite(parallelSourceReadWallMs)) {
                            sourceArchiveReadMs = Math.max(sourceArchiveReadMs, parallelSourceReadWallMs);
                        }
                        step4TimingBreakdown.termArchiveReadMs += sourceArchiveReadMs;
                        if (sourceTermFileBatchCount > 1) {
                            termFileIndex += sourceTermFileBatchCount - 1;
                        }
                        streamedImportCompleted = true;
                    } catch (error) {
                        const e = toError(error);
                        importWideSourceRunEnabled = false;
                        await termBankSourcePipeline.abortAndJoin();
                        this._throwIfCancelled();
                        if (e instanceof TermBankWasmResourceError || e instanceof DictionarySourceIntegrityError) { throw e; }
                        // Parallel workers transfer source buffers. Re-inflate
                        // clean buffers if the fast path needs to fall back.
                        if (streamedFastPathChunkCount > 0) {
                            throw new Error(`term file ${termFile.filename}: streaming fast path failed after partial import (${e.message})`);
                        }
                        this._logImport(`term file ${termFile.filename}: streaming fast path failed (${e.message}), using fallback parser`);
                    }
                } else {
                    this._logImport(`term file ${termFile.filename}: streaming wasm parser disabled by import flag`);
                }

                if (streamedImportCompleted) {
                    if (!termParseAlreadyAccounted) {
                        const totalFastReadMs = Math.max(0, Date.now() - tFastParseStart);
                        step4TimingBreakdown.termParseMs += Math.max(0, totalFastReadMs - streamChunkWorkMs);
                    }
                    if (lastFastTermBankReadProfile !== null) {
                        /** @type {Partial<NonNullable<ReturnType<typeof consumeLastTermBankWasmParseProfile>>> & {parallelSkipReason?: string|null}} */
                        const parserProfile = lastFastTermBankReadProfile.parserProfile ?? {};
                        recordPhaseTiming(`term-file-fast-path:${streamedTermFileLabel}`, tFastParseStart, {
                            batchedFileCount: Math.max(1, Math.round(streamedProgressAllowance / termFileProgressAllowance)),
                            rows: lastFastTermBankReadProfile.totalRows ?? null,
                            chunkCount: lastFastTermBankReadProfile.chunkCount ?? null,
                            importerMaterializationMs: lastFastTermBankReadProfile.materializationMs ?? null,
                            importerChunkSinkMs: lastFastTermBankReadProfile.chunkSinkMs ?? null,
                            sourceArchiveReadMs,
                            sourceBatchMaxBytes: termBankSourcePipeline.batchMaxBytes,
                            sourcePrefetchMaxBytes: termBankSourcePipeline.prefetchMaxBytes,
                            sourceInitialPrefetchFileCount: initialSourcePrefetch.fileCount,
                            sourceInitialPrefetchEstimatedBytes: initialSourcePrefetch.estimatedBytes,
                            zipUseWebWorkers: zipWorkerPolicy.useWebWorkers,
                            zipWebWorkersAutoDisabled: zipWorkerPolicy.autoDisabled,
                            sourceFirstBatchFileCount: zipWorkerPolicy.firstBatchFileCount,
                            sourceFirstBatchEstimatedBytes: zipWorkerPolicy.firstBatchEstimatedBytes,
                            sourceFirstBatchSizeKnown: zipWorkerPolicy.firstBatchSizeKnown,
                            parserExperiments: parserProfile.experiments ?? null,
                            parserFusedAttempts: parserProfile.fusedParseAttempts ?? 0,
                            parserFusedFallbacks: parserProfile.fusedParseFallbacks ?? 0,
                            parserDiscardedFusedMs: parserProfile.discardedFusedParseMs ?? 0,
                            parserDiscardedFusedRows: parserProfile.discardedFusedRows ?? 0,
                            parserBankSpanCount: parserProfile.bankSpanCount ?? 0,
                            parserEscapedKeyDecodeCount: parserProfile.escapedKeyDecodeCount ?? 0,
                            parserValidatedGlossaryReuseCount: parserProfile.validatedGlossaryReuseCount ?? 0,
                            parserGlobalExactContentReuseCount: parserProfile.globalExactContentReuseCount ?? 0,
                            parserFastGlossaryNormalizationCount: parserProfile.fastGlossaryNormalizationCount ?? 0,
                            parserFastGlossaryNormalizationFallbackCount: parserProfile.fastGlossaryNormalizationFallbackCount ?? 0,
                            parserFusedSingleBankGroups: parserProfile.fusedSingleBankGroups ?? 0,
                            parserNativeLookupScratchReusedBytes: parserProfile.nativeLookupScratchReusedBytes ?? 0,
                            parserNativeLookupScratchReuseGroups: parserProfile.nativeLookupScratchReuseGroups ?? 0,
                            parserNativeLookupScratchReuseMisses: parserProfile.nativeLookupScratchReuseMisses ?? 0,
                            parserNativeSegmentedLookupSegments: parserProfile.nativeSegmentedLookupSegments ?? 0,
                            parserNativeSegmentedLookupFallbacks: parserProfile.nativeSegmentedLookupFallbacks ?? 0,
                            parserDirectLookupArenaSegments: parserProfile.directLookupArenaSegments ?? 0,
                            parserDirectLookupArenaCopiedBytesAvoided: parserProfile.directLookupArenaCopiedBytesAvoided ?? 0,
                            parserLookupCompactionSourceValidationPasses: parserProfile.lookupCompactionSourceValidationPasses ?? 0,
                            parserMaxWasmHeapBytes: parserProfile.maxWasmHeapBytes ?? 0,
                            parserBufferSetupMs: parserProfile.bufferSetupMs ?? null,
                            parserAllocationMs: parserProfile.allocationMs ?? null,
                            parserCopyJsonMs: parserProfile.copyJsonMs ?? null,
                            parserParseBankMs: parserProfile.parseBankMs ?? null,
                            parserEncodeContentMs: parserProfile.encodeContentMs ?? null,
                            parserRecentContentDedupHitCount: parserProfile.recentContentDedupHitCount ?? null,
                            parserRowDecodeMs: parserProfile.rowDecodeMs ?? null,
                            parserMediaHintRowsSkipped: parserProfile.mediaHintRowsSkipped ?? 0,
                            parserChunkDispatchMs: parserProfile.chunkDispatchMs ?? null,
                            parserSourcePreparationMs: parserProfile.sourcePreparationMs ?? null,
                            parserSourceDeliveryMs: parserProfile.sourceDeliveryMs ?? null,
                            parserSourceTransferredBytes: parserProfile.sourceTransferredBytes ?? null,
                            parserSourceInflateMs: parserProfile.sourceInflateMs ?? null,
                            parserSourceCrcMs: parserProfile.sourceCrcMs ?? null,
                            parserSourceCrcScannedBytes: parserProfile.sourceCrcScannedBytes ?? null,
                            parserSourceCrcReusedBytes: parserProfile.sourceCrcReusedBytes ?? null,
                            parserSourceCrcReusedGlossaryCount: parserProfile.sourceCrcReusedGlossaryCount ?? null,
                            parserSourceCompressedBytes: parserProfile.sourceCompressedBytes ?? null,
                            parserSourceUncompressedBytes: parserProfile.sourceUncompressedBytes ?? null,
                            parserResultCopyMs: parserProfile.resultCopyMs ?? null,
                            parserCompactContentMetadataGroups: parserProfile.compactContentMetadataGroups ?? 0,
                            parserCompactContentMetadataBytesAvoided: parserProfile.compactContentMetadataBytesAvoided ?? 0,
                            parserResultDeliveryMs: parserProfile.resultDeliveryMs ?? null,
                            parserOrderedSinkWaitMs: parserProfile.orderedSinkWaitMs ?? null,
                            parserBorrowedContentResultCount: parserProfile.borrowedContentResultCount ?? null,
                            parserLookupIndexPrepareMs: parserProfile.lookupIndexPrepareMs ?? null,
                            parserLookupIndexCompactMs: parserProfile.lookupIndexCompactMs ?? null,
                            parserLookupIndexEncodeMs: parserProfile.lookupIndexEncodeMs ?? null,
                            parserParallelWorkerCount: parserProfile.parallelWorkerCount ?? null,
                            parserParallelRetiredWorkerCount: parserProfile.parallelRetiredWorkerCount ?? null,
                            parserParallelPipelineGroupsPerWorker: parserProfile.parallelPipelineGroupsPerWorker ?? null,
                            parserParallelGroupCount: parserProfile.parallelGroupCount ?? null,
                            parserParallelWorkerWallMs: parserProfile.parallelWorkerWallMs ?? null,
                            parserParallelSourceReadWallMs: parserProfile.parallelSourceReadWallMs ?? null,
                            parserParallelOwnedContentBytes: parserProfile.parallelOwnedContentBytes ?? null,
                            parserParallelPeakQueuedOwnedContentBytes: parserProfile.parallelPeakQueuedOwnedContentBytes ?? null,
                            parserParallelSkipReason: parserProfile.parallelSkipReason ?? null,
                            parserMetaCapacity: parserProfile.metaCapacity ?? null,
                            parserMetaAllocatedBytes: parserProfile.metaAllocatedBytes ?? null,
                            parserEncodedContentBytes: parserProfile.encodedContentBytes ?? null,
                            parserContentCapacity: parserProfile.contentCapacity ?? null,
                            parserInitialContentBytesPerRow: parserProfile.initialContentBytesPerRow ?? null,
                            parserChunkSize: parserProfile.chunkSize ?? null,
                            parserMinimalDecode: parserProfile.minimalDecode ?? null,
                            ...copyTermImportMetrics(artifactMetrics),
                        });
                    } else if (lastArtifactTermBankReadProfile !== null) {
                        const artifactReadBytesMs = lastArtifactTermBankReadProfile.readBytesMs ?? null;
                        recordPhaseTiming(`term-file-artifact-path:${termFile.filename}`, tFastParseStart, {
                            rows: lastArtifactTermBankReadProfile.totalRows ?? null,
                            chunkCount: lastArtifactTermBankReadProfile.chunkCount ?? null,
                            rowChunkSize: lastArtifactTermBankReadProfile.rowChunkSize ?? null,
                            artifactReadBytesMs,
                            artifactDecodeRowsMs: lastArtifactTermBankReadProfile.decodeRowsMs ?? null,
                            artifactReverseRowsMs: lastArtifactTermBankReadProfile.reverseRowsMs ?? null,
                            readingEqualsExpressionCount: lastArtifactTermBankReadProfile.readingEqualsExpressionCount ?? null,
                            sequencePresentCount: lastArtifactTermBankReadProfile.sequencePresentCount ?? null,
                            zeroScoreCount: lastArtifactTermBankReadProfile.zeroScoreCount ?? null,
                            nonZeroScoreCount: lastArtifactTermBankReadProfile.nonZeroScoreCount ?? null,
                            sharedGlossaryRowCount: lastArtifactTermBankReadProfile.sharedGlossaryRowCount ?? null,
                            contentLengthExtendedCount: lastArtifactTermBankReadProfile.contentLengthExtendedCount ?? null,
                            avgContentLength: lastArtifactTermBankReadProfile.avgContentLength ?? null,
                            avgExpressionLength: lastArtifactTermBankReadProfile.avgExpressionLength ?? null,
                            avgReadingLength: lastArtifactTermBankReadProfile.avgReadingLength ?? null,
                            artifactBulkAddTermsMs: artifactMetrics.bulkAddTermsMs,
                            artifactContentAppendMs: artifactMetrics.contentAppendMs,
                            artifactMetadataAppendMs: artifactMetrics.contentAppendMs,
                            artifactTermRecordBuildMs: artifactMetrics.termRecordBuildMs,
                            artifactTermRecordEncodeMs: artifactMetrics.termRecordEncodeMs,
                            artifactTermRecordWriteMs: artifactMetrics.termRecordWriteMs,
                            artifactTermsVtabInsertMs: artifactMetrics.termsVtabInsertMs,
                            artifactMetadataRebaseMs,
                            artifactSerializationMs: artifactMetrics.serializationMs,
                            artifactMediaResolveMs: artifactMetrics.mediaResolveMs,
                            artifactMediaWriteMs: artifactMetrics.mediaWriteMs,
                            importerChunkSinkMs: lastArtifactTermBankReadProfile.chunkSinkMs ?? null,
                        });
                    }
                    updateStreamedTermFileProgress(streamedProgressStartIndex, 1, 1, true, streamedProgressAllowance);
                } else {
                    const tTermParseStart = Date.now();
                    const termFileEntry = /** @type {import('@zip.js/zip.js').Entry} */ (termFile);
                    const termReadResult = await this._readTermBankFile(
                        termFileEntry,
                        version,
                        dictionaryTitle,
                        prefixWildcardsSupported,
                        useTermMediaRequirements,
                        enableTermEntryContentDedup,
                        termContentStorageMode,
                    );
                    step4TimingBreakdown.termParseMs += Math.max(0, Date.now() - tTermParseStart);
                    await processTermChunk(termFile, termReadResult.termList, termReadResult.requirements);
                }

                const termFileElapsedMs = Math.max(0, Date.now() - tTermFile);
                const termFileAccountedMs = (
                    artifactMetrics.bulkAddTermsMs +
                    artifactMetrics.serializationMs +
                    artifactMetrics.mediaResolveMs +
                    artifactMetrics.mediaWriteMs +
                    streamChunkWorkMs
                );
                step4TimingBreakdown.termFileNonParseWriteMs += Math.max(0, termFileElapsedMs - termFileAccountedMs);
                this._logImport(`term file ${termFile.filename}: total elapsed=${termFileElapsedMs}ms`);
            }

            // All term banks finished parsing; allow idle cores to scale media validation
            // and free parser worker heaps/threads immediately during the media tail.
            sourceMediaPreparation?.boost?.();
            if (sourceMediaPreparation !== null) {
                void disposeParallelTermBankParser().catch(() => {});
            }

            if (pendingCachedMediaPrefetch.length > 0) {
                if (!canPackSourceMedia && canPrefetchCachedArchiveImages && !this._mainThreadTermBankWasmActive) {
                    enqueueCachedMediaPrefetchBatch();
                } else {
                    deferredNoMetadataMediaRequirements.push(...pendingCachedMediaPrefetch.splice(0));
                    pendingCachedMediaCompressedBytes = 0;
                    pendingCachedMediaUncompressedBytes = 0;
                }
            }
            const hasPendingNoMetadataMedia = (
                deferredNoMetadataMediaRequirements.length > 0 ||
                deferredProjectedMediaChunks.length > 0 ||
                mediaPrefetchRemainingEntries < 256 ||
                cachedMediaPrefetchRemainingEntries < 512
            );
            // Start flushing residual pipelined term-content compression in the
            // background so media resolution/validation overlaps with the tail.
            const pendingTermContentFlush = hasPendingNoMetadataMedia ?
                dictionaryDatabase.queuePendingTermContentImportWrites() :
                null;
            if (pendingTermContentFlush !== null) {
                void pendingTermContentFlush.catch(() => {});
            } else {
                await dictionaryDatabase.queuePendingTermContentImportWrites();
            }
            if (hasPendingNoMetadataMedia && canPackSourceMedia && canWriteGenerationMedia) {
                // Overlap .mbti/.mbtr OPFS flush & close with the remaining media validation tail.
                dictionaryDatabase.beginEarlyTermRecordImportSessionEnd?.();
            } else if (termMetaFiles.length === 0 && kanjiFiles.length === 0 && kanjiMetaFiles.length === 0) {
                if (!hasPendingNoMetadataMedia) {
                    dictionaryDatabase.beginEarlyTermRecordImportSessionEnd?.();
                    dictionaryDatabase.beginEarlyTermContentImportSessionEnd?.();
                } else if (!canPackSourceMedia) {
                    dictionaryDatabase.beginEarlyTermRecordImportSessionEnd?.();
                }
            }

            const materializeDeferredProjectedMedia = () => {
                if (deferredProjectedMediaChunks.length === 0 || uniqueMediaPaths === null) { return; }
                /** @type {import('dictionary-importer').ImportRequirement[]} */
                const tempRequirements = [];
                for (const projectedMedia of deferredProjectedMediaChunks.splice(0)) {
                    const {rowIndexes, pathEnds, paths, diagnosticKeys: projectedDiagnosticKeys} = projectedMedia;
                    let projectedPathStart = 0;
                    for (let projectedIndex = 0; projectedIndex < rowIndexes.length; ++projectedIndex) {
                        const pathEnd = pathEnds[projectedIndex];
                        /** @type {{dictionary: string, diagnosticKeys: import('dictionary-importer').MediaImportDiagnosticKeys, diagnosticIndex: number}|null} */
                        let entry = null;
                        for (let i = projectedPathStart; i < pathEnd; ++i) {
                            const mediaPath = paths[i];
                            if (uniqueMediaPaths.has(mediaPath)) { continue; }
                            uniqueMediaPaths.add(mediaPath);
                            entry ??= {dictionary: dictionaryTitle, diagnosticKeys: projectedDiagnosticKeys, diagnosticIndex: projectedIndex};
                            tempRequirements.length = 0;
                            this._addFastMediaRequirement(mediaPath, entry, tempRequirements);
                            for (const requirement of tempRequirements) {
                                deferredNoMetadataMediaRequirements.push(this._createDeferredMediaRequirement(requirement));
                            }
                        }
                        projectedPathStart = pathEnd;
                    }
                }
                deferredProjectedMediaPathCount = 0;
            };

            const mediaProgressStartIndex = this._progressData.index;
            if (hasPendingNoMetadataMedia) {
                const tMediaResolveStart = Date.now();
                await mediaPrefetch;
                if (mediaPrefetchFailure !== null) { throw toError(mediaPrefetchFailure); }
                let mediaWriteMs = 0;
                const totalDeferredMediaCount = deferredNoMetadataMediaRequirements.length + deferredProjectedMediaPathCount;
                let packedCandidate = null;
                /** @type {import('./source-zip-media-preparation.js').SpeculativeExternalSourceMedia|null} */
                let externalPackedCandidate = null;
                if (canPackSourceMedia && totalDeferredMediaCount >= MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT &&
                archiveContent instanceof Blob && rawZipPayloadReader !== null) {
                    const prepared = await stagedSourceMedia.preparation;
                    this._throwIfCancelled();
                    if (prepared !== null && prepared.kind === 'external') {
                        externalPackedCandidate = prepared;
                    } else if (
                        canWriteGenerationMedia &&
                        prepared !== null &&
                        totalDeferredMediaCount >= (prepared.plan.descriptor.version === 3 ? MIN_EXTERNAL_SOURCE_ZIP_IMAGE_COUNT : MIN_SOURCE_ZIP_IMAGE_COUNT)
                    ) {
                        const hasProjectedChunks = deferredProjectedMediaChunks.length > 0;
                        /** @type {import('./dictionary-generation-media-store.js').GenerationMediaIndex|null} */
                        let plan = null;
                        const activeIncrementalRestrictor = /** @type {ReturnType<typeof createIncrementalGenerationMediaRestrictor>} */ (incrementalMediaRestrictor);
                        if (deferredNoMetadataMediaRequirements.length === 0 && activeIncrementalRestrictor !== null && prepared.plan.descriptor.version === incrementalMediaRestrictorVersion) {
                            while (incrementalMediaRestrictorChunkCursor < deferredProjectedMediaChunks.length) {
                                activeIncrementalRestrictor.addPaths(deferredProjectedMediaChunks[incrementalMediaRestrictorChunkCursor++].paths);
                            }
                            plan = activeIncrementalRestrictor.finalize(prepared.plan);
                        } else {
                            /** @type {Iterable<string>} */
                            let deferredPaths;
                            if (deferredNoMetadataMediaRequirements.length === 0 && deferredProjectedMediaChunks.length === 1) {
                                deferredPaths = deferredProjectedMediaChunks[0].paths;
                            } else {
                                const reqs = deferredNoMetadataMediaRequirements;
                                const projChunks = deferredProjectedMediaChunks;
                                deferredPaths = (function *iterDeferredPaths() {
                                    for (let i = 0; i < reqs.length; ++i) {
                                        yield reqs[i].source.path;
                                    }
                                    for (let chunkIndex = 0; chunkIndex < projChunks.length; ++chunkIndex) {
                                        const {paths} = projChunks[chunkIndex];
                                        for (let i = 0; i < paths.length; ++i) {
                                            yield paths[i];
                                        }
                                    }
                                })();
                            }
                            plan = restrictGenerationMediaIndex(prepared.plan, deferredPaths, hasProjectedChunks);
                        }
                        if (plan !== null) {
                            packedCandidate = {...prepared, plan};
                            sourcePackedMediaParallel = true;
                        }
                    }
                    if (packedCandidate === null && externalPackedCandidate === null) {
                        materializeDeferredProjectedMedia();
                        await discardStagedSourceMedia();
                        this._throwIfCancelled();
                        if (canWriteGenerationMedia && deferredNoMetadataMediaRequirements.length >= MIN_SOURCE_ZIP_IMAGE_COUNT) {
                            const original = await preparePackedSourceZipMedia(archiveContent, deferredNoMetadataMediaRequirements, fileMap, rawZipPayloadReader, () => this._throwIfCancelled());
                            if (original !== null) {
                                const {blob, records, ...metrics} = original;
                                const plan = createGenerationMediaIndex(records, blob.size);
                                if (plan !== null) { packedCandidate = {blob, plan, metrics}; }
                            }
                        }
                    }
                }
                sourceMediaPreparation?.cancel();
                if (!sourcePackedMediaParallel && (stagedSourceMedia.preparation !== null || stagedSourceMedia.write !== null)) {
                    await discardStagedSourceMedia();
                }
                let mediaCount = 0;
                let generationMediaPlan = packedCandidate?.plan ?? null;
                let externalPackedMediaHandled = false;
                if (packedCandidate !== null && generationMediaPlan !== null) {
                    this._throwIfCancelled();
                    const {blob, metrics} = packedCandidate;
                    const recordCount = generationMediaPlan.descriptor.count;
                    const appendStart = Date.now();
                    if (stagedSourceMedia.write !== null) {
                        const staged = stagedSourceMedia.write;
                        const canOverlapSeal = (
                            stagedSourceMedia.failure === null &&
                            'beginSeal' in staged &&
                            typeof staged.beginSeal === 'function'
                        );
                        try {
                            if (canOverlapSeal) {
                                staged.beginSeal(generationMediaPlan);
                            } else {
                                await staged.seal(generationMediaPlan);
                            }
                            sourcePackedMediaEarlyPayload = true;
                        } catch (error) {
                            // The source plan still contains verified bytes.
                            // Reclaim the staging writer before retrying.
                            await staged.discard();
                            this._logImport(toError(error).message);
                        }
                        stagedSourceMedia.write = null;
                    }
                    if (!sourcePackedMediaEarlyPayload) {
                        this._throwIfCancelled();
                        if (blob === null || !await dictionaryDatabase.writeGenerationMedia(blob, generationMediaPlan)) {
                            generationMediaPlan = null;
                            sourcePackedMediaParallel = false;
                        }
                    }
                    this._throwIfCancelled();
                    if (generationMediaPlan !== null) {
                        // Generation media is confirmed and nothing else writes to termContentStore;
                        // overlap its OPFS flush/close with generation media finalization.
                        dictionaryDatabase.beginEarlyTermContentImportSessionEnd?.();
                        sourcePackedMediaAppendMs = Math.max(0, Date.now() - appendStart);
                        mediaWriteMs += sourcePackedMediaAppendMs;
                        sourcePackedMediaBytes = blob !== null ? blob.size : generationMediaPlan.descriptor.dataBytes;
                        sourceGenerationMedia = generationMediaPlan.descriptor;
                        mediaCount += recordCount;
                        counts.media.total += recordCount;
                        sourcePackedMediaEntryCount = recordCount;
                        step4TimingBreakdown.mediaZipBatchReadMs += metrics.readMs;
                        step4TimingBreakdown.mediaZipBatchInflateMs += metrics.validationMs;
                        step4TimingBreakdown.mediaZipBatchCount += metrics.rangeReadCount;
                        step4TimingBreakdown.mediaZipBatchEntryCount += recordCount;
                        step4TimingBreakdown.mediaZipBatchRangeBytes += metrics.rangeReadBytes;
                        step4TimingBreakdown.mediaZipBatchCompressedBytes += metrics.compressedBytes;
                        step4TimingBreakdown.mediaZipBatchUncompressedBytes += metrics.uncompressedBytes;
                    }
                }
                if (generationMediaPlan === null) {
                    materializeDeferredProjectedMedia();
                }
                if (
                    generationMediaPlan === null &&
                    externalPackedCandidate !== null &&
                    deferredNoMetadataMediaRequirements.length > 0
                ) {
                    const externalResult = await this._tryImportExternalPackedSourceMedia(
                        dictionaryDatabase,
                        dictionaryTitle,
                        externalPackedCandidate,
                        deferredNoMetadataMediaRequirements,
                    );
                    if (externalResult !== null) {
                        const {metrics} = externalPackedCandidate;
                        mediaWriteMs += externalResult.writeMs;
                        sourcePackedMediaAppendMs = externalResult.writeMs;
                        sourcePackedMediaBytes = externalPackedCandidate.blob.size;
                        sourcePackedMediaEntryCount = externalResult.rowCount;
                        sourcePackedMediaParallel = true;
                        mediaCount += externalResult.rowCount;
                        counts.media.total += externalResult.rowCount;
                        step4TimingBreakdown.mediaZipBatchReadMs += metrics.readMs;
                        step4TimingBreakdown.mediaZipBatchInflateMs += metrics.validationMs;
                        step4TimingBreakdown.mediaZipBatchCount += metrics.rangeReadCount;
                        step4TimingBreakdown.mediaZipBatchEntryCount += externalResult.rowCount;
                        step4TimingBreakdown.mediaZipBatchRangeBytes += metrics.rangeReadBytes;
                        step4TimingBreakdown.mediaZipBatchCompressedBytes += metrics.compressedBytes;
                        step4TimingBreakdown.mediaZipBatchUncompressedBytes += metrics.uncompressedBytes;
                        externalPackedMediaHandled = true;
                    }
                }
                if (
                    generationMediaPlan === null &&
                    !externalPackedMediaHandled &&
                    smallSourceMediaPreparation !== null &&
                    deferredNoMetadataMediaRequirements.length > 0
                ) {
                    const preparedSmall = await smallSourceMediaPreparation.result;
                    this._throwIfCancelled();
                    if (preparedSmall !== null) {
                        /** @type {Map<string, number>} */
                        const indexByPath = new Map();
                        for (let i = 0; i < preparedSmall.filenames.length; ++i) {
                            indexByPath.set(preparedSmall.filenames[i], i);
                        }
                        /** @type {Array<{dictionary: string, path: string, mediaType: string, width: number, height: number, bytes: Uint8Array, compressionMethod: number, uncompressedLength: number}>} */
                        const items = [];
                        /** @type {Set<string>} */
                        const seenPaths = new Set();
                        let allMatched = true;
                        for (let i = 0; i < deferredNoMetadataMediaRequirements.length; ++i) {
                            const req = deferredNoMetadataMediaRequirements[i];
                            if (
                                req.type !== 'image' &&
                                req.type !== 'structured-content-image' &&
                                req.type !== 'image-reference'
                            ) {
                                allMatched = false;
                                break;
                            }
                            const path = req.source.path;
                            if (this._imageMetadataByPath.has(path) || seenPaths.has(path)) { continue; }
                            if (this._pendingImageMediaByPath.has(path)) {
                                allMatched = false;
                                break;
                            }
                            const idx = indexByPath.get(path);
                            if (typeof idx !== 'number') {
                                allMatched = false;
                                break;
                            }
                            const packedOffset = preparedSmall.packedOffsets[idx];
                            const packedLength = preparedSmall.packedLengths[idx];
                            const mediaType = preparedSmall.mediaTypes[idx];
                            seenPaths.add(path);
                            items.push({
                                dictionary: dictionaryTitle,
                                path,
                                mediaType,
                                width: 0,
                                height: 0,
                                bytes: preparedSmall.payloadBytes.subarray(packedOffset, packedOffset + packedLength),
                                compressionMethod: preparedSmall.compressionMethods[idx],
                                uncompressedLength: preparedSmall.uncompressedLengths[idx],
                            });
                        }
                        if (allMatched && items.length > 0) {
                            const tMediaWriteStart = Date.now();
                            const wrote = await this._writeExternalMediaRows(
                                dictionaryDatabase,
                                items,
                                () => !acceptMediaPrefetch || importSession.failed || this._isCancelled(),
                            );
                            if (wrote) {
                                this._throwIfCancelled();
                                for (let i = 0; i < items.length; ++i) {
                                    this._imageMetadataByPath.set(items[i].path, {mediaType: items[i].mediaType, width: 0, height: 0});
                                }
                                mediaWriteMs += Math.max(0, Date.now() - tMediaWriteStart);
                                mediaCount += items.length;
                                counts.media.total += items.length;
                                const {metrics} = preparedSmall;
                                step4TimingBreakdown.mediaZipBatchReadMs += metrics.readMs;
                                step4TimingBreakdown.mediaZipBatchInflateMs += metrics.validationMs;
                                step4TimingBreakdown.mediaZipBatchCount += metrics.rangeReadCount;
                                step4TimingBreakdown.mediaZipBatchEntryCount += items.length;
                                step4TimingBreakdown.mediaZipBatchRangeBytes += metrics.rangeReadBytes;
                                step4TimingBreakdown.mediaZipBatchCompressedBytes += metrics.compressedBytes;
                                step4TimingBreakdown.mediaZipBatchUncompressedBytes += metrics.uncompressedBytes;
                                externalPackedMediaHandled = true;
                            }
                        }
                    }
                }
                smallSourceMediaPreparation?.cancel();
                const mediaProgressTotal = deferredNoMetadataMediaRequirements.length + prefetchedNoMetadataMedia.length;
                const useExternalDeferredMedia = (
                    mediaProgressTotal >= EXTERNAL_DEFERRED_MEDIA_MIN_COUNT &&
                    typeof dictionaryDatabase.appendMediaContentBytes === 'function' &&
                    typeof dictionaryDatabase.bulkAddExternalMediaRows === 'function' &&
                    typeof dictionaryDatabase.flushMediaContentImportWrites === 'function'
                );
                mediaCount += await this._importDeferredMediaRequirements(
                    (generationMediaPlan === null && !externalPackedMediaHandled) ? deferredNoMetadataMediaRequirements : [],
                    prefetchedNoMetadataMedia,
                    fileMap,
                    async (media, processed, _total, rawDirectItems) => {
                        const tMediaWriteStart = Date.now();
                        if (useExternalDeferredMedia && Array.isArray(rawDirectItems) && rawDirectItems.length > 0) {
                            const items = rawDirectItems.map((item) => ({
                                dictionary: item.dictionary,
                                path: item.path,
                                mediaType: item.mediaType,
                                width: 0,
                                height: 0,
                                bytes: item.bytes,
                            }));
                            if (!(await this._writeExternalMediaRows(dictionaryDatabase, items))) {
                                await bulkAdd('media', rawDirectItems.map((item) => ({
                                    dictionary: item.dictionary,
                                    path: item.path,
                                    mediaType: item.mediaType,
                                    width: 0,
                                    height: 0,
                                    content: new Uint8Array(item.bytes).buffer,
                                })), {trackProgress: false});
                            }
                        }
                        if (useExternalDeferredMedia && media.length > 0) {
                            const items = media.map((item) => ({
                                dictionary: item.dictionary,
                                path: item.path,
                                mediaType: item.mediaType,
                                width: item.width,
                                height: item.height,
                                bytes: new Uint8Array(item.content),
                            }));
                            if (!(await this._writeExternalMediaRows(dictionaryDatabase, items))) {
                                await bulkAdd('media', media, {trackProgress: false});
                            }
                        } else if (media.length > 0) {
                            await bulkAdd('media', media, {trackProgress: false});
                        }
                        const writeMs = Math.max(0, Date.now() - tMediaWriteStart);
                        mediaWriteMs += writeMs;
                        const batchRowCount = media.length + (Array.isArray(rawDirectItems) ? rawDirectItems.length : 0);
                        counts.media.total += batchRowCount;
                        this._progressData.index = mediaProgressStartIndex + (mediaProgressTotal > 0 ? deferredMediaProgressAllowance * processed / mediaProgressTotal : deferredMediaProgressAllowance);
                        this._progress();
                        this._logImport(`deferred media batch: processed=${processed}/${mediaProgressTotal} rows=${batchRowCount} write=${writeMs}ms`);
                    },
                    rawZipPayloadReader,
                    step4TimingBreakdown,
                    useExternalDeferredMedia,
                );
                // endImportSession() flushes all term-content OPFS writes before
                // SQLite COMMIT; avoid stalling mid-import on a synchronous drain.
                const mediaTotalMs = Math.max(0, Date.now() - tMediaResolveStart);
                step4TimingBreakdown.mediaResolveMs += Math.max(0, mediaTotalMs - mediaWriteMs);
                step4TimingBreakdown.mediaWriteMs += mediaWriteMs;
                this._logImport(`deferred no-metadata media: rows=${mediaCount} total=${mediaTotalMs}ms write=${mediaWriteMs}ms`);
                deferredNoMetadataMediaRequirements.length = 0;
                deferredProjectedMediaChunks.length = 0;
                deferredProjectedMediaPathCount = 0;
                if (termMetaFiles.length === 0 && kanjiFiles.length === 0 && kanjiMetaFiles.length === 0) {
                    dictionaryDatabase.beginEarlyTermContentImportSessionEnd?.();
                }
            }
            this._progressData.index = mediaProgressStartIndex + deferredMediaProgressAllowance;
            this._progress();

            if (pendingTermContentFlush !== null) {
                await pendingTermContentFlush;
            }
            if (!this._skipMediaImport) {
                const tMediaResolveStart = Date.now();
                let mediaWriteMs = 0;
                await this._importMdictMediaFiles(fileMap, dictionaryTitle, artifactArchiveImageFileEntries, async (media) => {
                    const tMediaWriteStart = Date.now();
                    await bulkAdd('media', media, {trackProgress: false});
                    mediaWriteMs += Math.max(0, Date.now() - tMediaWriteStart);
                    counts.media.total += media.length;
                    this._progress();
                });
                step4TimingBreakdown.mediaResolveMs += Math.max(0, Date.now() - tMediaResolveStart - mediaWriteMs);
                step4TimingBreakdown.mediaWriteMs += mediaWriteMs;
            }

            await dictionaryDatabase.queuePendingTermContentImportWrites();

            for (const termMetaFile of termMetaFiles) {
                const tTermMetaFile = Date.now();
                let termMetaList = /** @type {import('dictionary-database').DatabaseTermMeta[]} */ (await this._readFileSequence([termMetaFile], this._convertTermMetaBankEntry.bind(this), dictionaryTitle));
                step4TimingBreakdown.termMetaReadMs += Math.max(0, Date.now() - tTermMetaFile);

                const tMetaWriteStart = Date.now();
                await bulkAdd('termMeta', termMetaList);
                step4TimingBreakdown.bulkAddTagsMetaMs += Math.max(0, Date.now() - tMetaWriteStart);
                for (const [key, value] of Object.entries(this._getMetaCounts(termMetaList))) {
                    if (key in counts.termMeta) {
                        counts.termMeta[key] += value;
                    } else {
                        counts.termMeta[key] = value;
                    }
                }

                this._progress();
                this._logImport(`termMeta file ${termMetaFile.filename}: entries=${termMetaList.length} elapsed=${Date.now() - tTermMetaFile}ms`);

                termMetaList = [];
            }

            for (const kanjiFile of kanjiFiles) {
                const tKanjiFile = Date.now();
                let kanjiList = /** @type {import('dictionary-database').DatabaseKanjiEntry[]} */ (await (
                    version === 1 ?
                        this._readFileSequence([kanjiFile], this._convertKanjiBankEntryV1.bind(this), dictionaryTitle) :
                        this._readFileSequence([kanjiFile], this._convertKanjiBankEntryV3.bind(this), dictionaryTitle)
                ));
                step4TimingBreakdown.kanjiReadMs += Math.max(0, Date.now() - tKanjiFile);

                const tKanjiWriteStart = Date.now();
                await bulkAdd('kanji', kanjiList);
                step4TimingBreakdown.bulkAddTagsMetaMs += Math.max(0, Date.now() - tKanjiWriteStart);
                counts.kanji.total += kanjiList.length;

                this._progress();
                this._logImport(`kanji file ${kanjiFile.filename}: entries=${kanjiList.length} elapsed=${Date.now() - tKanjiFile}ms`);

                kanjiList = [];
            }

            for (const kanjiMetaFile of kanjiMetaFiles) {
                const tKanjiMetaFile = Date.now();
                let kanjiMetaList = /** @type {import('dictionary-database').DatabaseKanjiMetaFrequency[]} */ (await this._readFileSequence([kanjiMetaFile], this._convertKanjiMetaBankEntry.bind(this), dictionaryTitle));
                step4TimingBreakdown.kanjiMetaReadMs += Math.max(0, Date.now() - tKanjiMetaFile);

                const tKanjiMetaWriteStart = Date.now();
                await bulkAdd('kanjiMeta', kanjiMetaList);
                step4TimingBreakdown.bulkAddTagsMetaMs += Math.max(0, Date.now() - tKanjiMetaWriteStart);
                for (const [key, value] of Object.entries(this._getMetaCounts(kanjiMetaList))) {
                    if (key in counts.kanjiMeta) {
                        counts.kanjiMeta[key] += value;
                    } else {
                        counts.kanjiMeta[key] = value;
                    }
                }

                this._progress();
                this._logImport(`kanjiMeta file ${kanjiMetaFile.filename}: entries=${kanjiMetaList.length} elapsed=${Date.now() - tKanjiMetaFile}ms`);

                kanjiMetaList = [];
            }

            if (prefetchedTagBankFlushed) {
                this._progressData.index += bulkAddProgressAllowance;
                this._progress();
            } else {
                for (const tagFile of tagFiles) {
                    const tTagFile = Date.now();
                    let tagList = await (prefetchedTagBank ?? this._readFileSequence([tagFile], convertTag, dictionaryTitle));
                    step4TimingBreakdown.tagReadMs += Math.max(0, Date.now() - tTagFile);

                    const tTagWriteStart = Date.now();
                    await bulkAdd('tagMeta', tagList);
                    step4TimingBreakdown.bulkAddTagsMetaMs += Math.max(0, Date.now() - tTagWriteStart);
                    counts.tagMeta.total += tagList.length;

                    this._progress();
                    this._logImport(`tag file ${tagFile.filename}: entries=${tagList.length} elapsed=${Date.now() - tTagFile}ms`);

                    tagList = [];
                }
            }
            if (indexTags.length > 0) {
                // Embedded legacy tags belong to the dictionary, not each tag bank.
                const tIndexTagWriteStart = Date.now();
                await bulkAdd('tagMeta', indexTags);
                step4TimingBreakdown.bulkAddTagsMetaMs += Math.max(0, Date.now() - tIndexTagWriteStart);
                counts.tagMeta.total += indexTags.length;
                this._progress();
            }
            const importDataBanksElapsedMs = Math.max(0, Date.now() - tImportBanksStart);
            const fastPathProfile = lastFastTermBankReadProfile?.parserProfile ?? null;
            const sourceRangeReadCounts = rawZipPayloadReader?.getCoalescedRangeReadCounts() ?? {logicalRequests: 0, physicalRanges: 0};
            const step4AccountedMs = (
                step4TimingBreakdown.termParseMs +
                step4TimingBreakdown.termSerializationMs +
                step4TimingBreakdown.bulkAddTermsMs +
                step4TimingBreakdown.bulkAddTagsMetaMs +
                step4TimingBreakdown.mediaResolveMs +
                step4TimingBreakdown.mediaWriteMs
            );
            recordPhaseTiming('import-data-banks', tImportBanksStart, {
                terms: counts.terms.total,
                termMeta: counts.termMeta.total,
                kanji: counts.kanji.total,
                kanjiMeta: counts.kanjiMeta.total,
                tagMeta: counts.tagMeta.total,
                media: counts.media.total,
                step4TermParseMs: Math.max(0, step4TimingBreakdown.termParseMs),
                step4TermArchiveReadMs: Math.max(0, step4TimingBreakdown.termArchiveReadMs),
                step4TermSerializationMs: Math.max(0, step4TimingBreakdown.termSerializationMs),
                step4BulkAddTermsMs: Math.max(0, step4TimingBreakdown.bulkAddTermsMs),
                step4BulkAddTagsMetaMs: Math.max(0, step4TimingBreakdown.bulkAddTagsMetaMs),
                step4MediaResolveMs: Math.max(0, step4TimingBreakdown.mediaResolveMs),
                step4MediaWriteMs: Math.max(0, step4TimingBreakdown.mediaWriteMs),
                step4MediaZipBatchReadMs: Math.max(0, step4TimingBreakdown.mediaZipBatchReadMs),
                step4MediaZipBatchInflateMs: Math.max(0, step4TimingBreakdown.mediaZipBatchInflateMs),
                step4MediaZipBatchCount: step4TimingBreakdown.mediaZipBatchCount,
                step4MediaZipBatchEntryCount: step4TimingBreakdown.mediaZipBatchEntryCount,
                step4MediaZipBatchRangeBytes: step4TimingBreakdown.mediaZipBatchRangeBytes,
                step4MediaZipBatchCompressedBytes: step4TimingBreakdown.mediaZipBatchCompressedBytes,
                step4MediaZipBatchUncompressedBytes: step4TimingBreakdown.mediaZipBatchUncompressedBytes,
                step4SourcePackedMediaEntryCount: sourcePackedMediaEntryCount,
                step4SourcePackedMediaBytes: sourcePackedMediaBytes,
                step4SourcePackedMediaAppendMs: sourcePackedMediaAppendMs,
                step4SourcePackedMediaParallel: sourcePackedMediaParallel,
                step4SourcePackedMediaEarlyPayload: sourcePackedMediaEarlyPayload,
                step4TermFileNonParseWriteMs: Math.max(0, step4TimingBreakdown.termFileNonParseWriteMs),
                step4ArtifactPreloadMs: Math.max(0, step4ArtifactPreloadMs),
                step4ArtifactReadBytesMs: Math.max(0, step4ArtifactReadBytesMs),
                step4ArtifactMetadataRebaseMs: Math.max(0, step4ArtifactMetadataRebaseMs),
                step4ArtifactMetadataAppendMs: Math.max(0, step4ArtifactMetadataAppendMs),
                step4SharedGlossaryAppendMs: Math.max(0, step4SharedGlossaryAppendMs),
                step4TermMetaReadMs: Math.max(0, step4TimingBreakdown.termMetaReadMs),
                step4KanjiReadMs: Math.max(0, step4TimingBreakdown.kanjiReadMs),
                step4KanjiMetaReadMs: Math.max(0, step4TimingBreakdown.kanjiMetaReadMs),
                step4TagReadMs: Math.max(0, step4TimingBreakdown.tagReadMs),
                step4TagPrefetchUsed: prefetchedTagBank !== null,
                step4AccountedMs: Math.max(0, step4AccountedMs),
                step4OtherMs: Math.max(0, importDataBanksElapsedMs - step4AccountedMs),
                fastPathChunkCount: lastFastTermBankReadProfile?.chunkCount ?? null,
                fastPathChunkSinkMs: lastFastTermBankReadProfile?.chunkSinkMs ?? null,
                fastPathParserExperiments: this._termBankExperiments,
                fastPathParserEffectiveExperiments: fastPathProfile?.experiments ?? null,
                fastPathParserFusedAttempts: fastPathProfile?.fusedParseAttempts ?? 0,
                fastPathParserFusedFallbacks: fastPathProfile?.fusedParseFallbacks ?? 0,
                fastPathParserDiscardedFusedMs: fastPathProfile?.discardedFusedParseMs ?? 0,
                fastPathParserDiscardedFusedRows: fastPathProfile?.discardedFusedRows ?? 0,
                fastPathParserBankSpanCount: fastPathProfile?.bankSpanCount ?? 0,
                fastPathParserEscapedKeyDecodeCount: fastPathProfile?.escapedKeyDecodeCount ?? 0,
                fastPathParserValidatedGlossaryReuseCount: fastPathProfile?.validatedGlossaryReuseCount ?? 0,
                fastPathParserGlobalExactContentReuseCount: fastPathProfile?.globalExactContentReuseCount ?? 0,
                fastPathParserFastGlossaryNormalizationCount: fastPathProfile?.fastGlossaryNormalizationCount ?? 0,
                fastPathParserFastGlossaryNormalizationFallbackCount: fastPathProfile?.fastGlossaryNormalizationFallbackCount ?? 0,
                fastPathParserFusedSingleBankGroups: fastPathProfile?.fusedSingleBankGroups ?? 0,
                fastPathParserNativeLookupScratchReusedBytes: fastPathProfile?.nativeLookupScratchReusedBytes ?? 0,
                fastPathParserNativeLookupScratchReuseGroups: fastPathProfile?.nativeLookupScratchReuseGroups ?? 0,
                fastPathParserNativeLookupScratchReuseMisses: fastPathProfile?.nativeLookupScratchReuseMisses ?? 0,
                fastPathParserNativeSegmentedLookupSegments: fastPathProfile?.nativeSegmentedLookupSegments ?? 0,
                fastPathParserNativeSegmentedLookupFallbacks: fastPathProfile?.nativeSegmentedLookupFallbacks ?? 0,
                fastPathParserDirectLookupArenaSegments: fastPathProfile?.directLookupArenaSegments ?? 0,
                fastPathParserDirectLookupArenaCopiedBytesAvoided: fastPathProfile?.directLookupArenaCopiedBytesAvoided ?? 0,
                fastPathParserLookupCompactionSourceValidationPasses: fastPathProfile?.lookupCompactionSourceValidationPasses ?? 0,
                fastPathParserMaxWasmHeapBytes: fastPathProfile?.maxWasmHeapBytes ?? 0,
                fastPathParserBufferSetupMs: fastPathProfile?.bufferSetupMs ?? null,
                fastPathParserAllocationMs: fastPathProfile?.allocationMs ?? null,
                fastPathParserCopyJsonMs: fastPathProfile?.copyJsonMs ?? null,
                fastPathParserParseBankMs: fastPathProfile?.parseBankMs ?? null,
                fastPathParserEncodeContentMs: fastPathProfile?.encodeContentMs ?? null,
                fastPathParserRecentContentDedupHitCount: fastPathProfile?.recentContentDedupHitCount ?? null,
                fastPathParserRowDecodeMs: fastPathProfile?.rowDecodeMs ?? null,
                fastPathParserMediaHintRowsSkipped: fastPathProfile?.mediaHintRowsSkipped ?? 0,
                fastPathParserStringPlanMs: fastPathProfile?.nativeStringPlanMs ?? null,
                fastPathParserChunkDispatchMs: fastPathProfile?.chunkDispatchMs ?? null,
                fastPathParserSourcePreparationMs: fastPathProfile?.sourcePreparationMs ?? null,
                fastPathParserSourceDeliveryMs: fastPathProfile?.sourceDeliveryMs ?? null,
                fastPathParserSourceTransferredBytes: fastPathProfile?.sourceTransferredBytes ?? null,
                fastPathParserSourceInflateMs: fastPathProfile?.sourceInflateMs ?? null,
                fastPathParserSourceCrcMs: fastPathProfile?.sourceCrcMs ?? null,
                fastPathParserSourceCrcScannedBytes: fastPathProfile?.sourceCrcScannedBytes ?? null,
                fastPathParserSourceCrcReusedBytes: fastPathProfile?.sourceCrcReusedBytes ?? null,
                fastPathParserSourceCrcReusedGlossaryCount: fastPathProfile?.sourceCrcReusedGlossaryCount ?? null,
                fastPathParserSourceCompressedBytes: fastPathProfile?.sourceCompressedBytes ?? null,
                fastPathParserSourceUncompressedBytes: fastPathProfile?.sourceUncompressedBytes ?? null,
                fastPathParserMaxDenseFormMetaCapacity: fastPathProfile?.maxDenseFormMetaCapacity ?? 0,
                fastPathParserMaxCompressedRetryInputBytes: fastPathProfile?.maxCompressedRetryInputBytes ?? 0,
                fastPathParserResultCopyMs: fastPathProfile?.resultCopyMs ?? null,
                fastPathParserCompactContentMetadataGroups: fastPathProfile?.compactContentMetadataGroups ?? 0,
                fastPathParserCompactContentMetadataBytesAvoided: fastPathProfile?.compactContentMetadataBytesAvoided ?? 0,
                fastPathParserResultDeliveryMs: fastPathProfile?.resultDeliveryMs ?? null,
                fastPathParserOrderedSinkWaitMs: fastPathProfile?.orderedSinkWaitMs ?? null,
                fastPathParserBorrowedContentResultCount: fastPathProfile?.borrowedContentResultCount ?? null,
                fastPathParserLookupIndexPrepareMs: fastPathProfile?.lookupIndexPrepareMs ?? null,
                fastPathParserLookupIndexCompactMs: fastPathProfile?.lookupIndexCompactMs ?? null,
                fastPathParserLookupIndexEncodeMs: fastPathProfile?.lookupIndexEncodeMs ?? null,
                fastPathParserParallelWorkerCount: fastPathProfile?.parallelWorkerCount ?? null,
                fastPathParserParallelRetiredWorkerCount: fastPathProfile?.parallelRetiredWorkerCount ?? null,
                fastPathParserParallelPipelineGroupsPerWorker: fastPathProfile?.parallelPipelineGroupsPerWorker ?? null,
                fastPathParserParallelGroupCount: fastPathProfile?.parallelGroupCount ?? null,
                fastPathParserParallelWorkerWallMs: fastPathProfile?.parallelWorkerWallMs ?? null,
                fastPathParserParallelSourceReadWallMs: fastPathProfile?.parallelSourceReadWallMs ?? null,
                fastPathParserParallelOwnedContentBytes: fastPathProfile?.parallelOwnedContentBytes ?? null,
                fastPathParserParallelPeakQueuedOwnedContentBytes: fastPathProfile?.parallelPeakQueuedOwnedContentBytes ?? null,
                fastPathParserParallelSkipReason: fastPathProfile?.parallelSkipReason ?? null,
                sourceZipLogicalRangeReadCount: sourceRangeReadCounts.logicalRequests,
                sourceZipPhysicalRangeReadCount: sourceRangeReadCounts.physicalRanges,
                sourceInitialPrefetchFileCount: initialSourcePrefetch.fileCount,
                sourceInitialPrefetchEstimatedBytes: initialSourcePrefetch.estimatedBytes,
                zipUseWebWorkers: zipWorkerPolicy.useWebWorkers,
                zipWebWorkersAutoDisabled: zipWorkerPolicy.autoDisabled,
                sourceFirstBatchFileCount: zipWorkerPolicy.firstBatchFileCount,
                sourceFirstBatchEstimatedBytes: zipWorkerPolicy.firstBatchEstimatedBytes,
                sourceFirstBatchSizeKnown: zipWorkerPolicy.firstBatchSizeKnown,
                useMediaPipeline,
                hasArchiveImageMediaFiles,
            });

            // Finalize dictionary descriptor
            this._progressNextStep(0);
            const tFinalizeDescriptorStart = Date.now();

            const stylesFileName = 'styles.css';
            if (typeof preloadedStyles === 'string') {
                styles = preloadedStyles;
                const cssErrors = this._validateCss(styles);
                if (cssErrors.length > 0) {
                    throw cssErrors[0];
                }
            } else if (prefetchedStyles !== null) {
                styles = await prefetchedStyles;
                const cssErrors = this._validateCss(styles);
                if (cssErrors.length > 0) {
                    throw cssErrors[0];
                }
            } else {
                const stylesFile = fileMap.get(stylesFileName);
                if (typeof stylesFile !== 'undefined') {
                    styles = await this._getData(stylesFile, new TextWriter());
                    const cssErrors = this._validateCss(styles);
                    if (cssErrors.length > 0) {
                        throw cssErrors[0];
                    }
                }
            }
            recordPhaseTiming('finalize-descriptor', tFinalizeDescriptorStart, {
                hasStyles: styles.length > 0,
            });
            importSuccess = true;
            summaryDetails = {prefixWildcardsSupported, counts, styles, yomitanVersion, importSuccess};
            summary = this._createSummary(dictionaryTitle, version, index, summaryDetails);
            if (sourceGenerationMedia !== null) { summary.generationMedia = sourceGenerationMedia; }
            if (sourceDictionaryTitle !== dictionaryTitle) {
                summary.sourceTitle = sourceDictionaryTitle;
            }
            if (isStagedDictionaryUpdate) {
                summary.transientUpdateStage = 'update-staging';
                summary.updateSessionToken = updateToken;
            }
        } catch (e) {
            importSession.recordFailure(e);
            recordPhaseTiming('import-data-banks', tImportBanksStart, {
                ok: false,
            });
        } finally {
            acceptMediaPrefetch = false;
            rawZipPayloadReader?.stopPrefetch();
            sourceMediaPreparation?.cancel();
            smallSourceMediaPreparation?.cancel();
            await cancelPrestartedParallelTermBankRun(compressedImportRunPlan?.loaders ?? null);
            pendingMediaGeometry = null;
            pendingEarlyMediaRanges.length = 0;
            if (stagedSourceMedia.preparation !== null || stagedSourceMedia.write !== null) {
                try {
                    await discardStagedSourceMedia();
                } catch (error) {
                    importSession.recordFailure(error);
                }
            }
            // A failed sink can leave media decoders pending. Abort and join
            // direct reads before waiting for prefetch or closing the archive.
            await this._directZipReads?.dispose();
            await prefetchedTagBank?.catch(() => {});
            await prefetchedStyles?.catch(() => {});
            await mediaPrefetch;
            rawZipPayloadReader?.dispose();
            if (this._activeRawZipPayloadReader === rawZipPayloadReader) {
                this._activeRawZipPayloadReader = null;
            }
            prefetchedNoMetadataMedia.length = 0;
            eventLoopYielder.close();
            if (!importSession.failed) {
                try {
                    if (this._isCancelled()) {
                        importSession.recordFailure(new Error('Dictionary import was cancelled'));
                    }
                } catch (error) {
                    // A failing cancellation predicate is itself an import
                    // failure, but it must not bypass owned-session cleanup.
                    importSession.recordFailure(error);
                }
            }
            this._ignoreCancellation = true;
            if (typeof details.operationId === 'string' && details.operationId.length > 0) {
                summary.storageImportOperationId = details.operationId;
            }
            await importSession.disposeImportResources();
            this._setProgressInterval(previousProgressInterval);
            const tBulkFinalizationStart = Date.now();
            try {
                this._progressNextStep(20, false);
                this._progressData.index = 0;
                this._progress();
            } catch (error) {
                // Progress delivery is outside the persistence boundary. A sink
                // failure must still drive the owned database session through
                // abort/finalization instead of escaping this finally block.
                importSession.recordFailure(error);
            }
            const bulkFinalizationDetails = await importSession.finalizeBulkImport((checkpointIndex, total) => {
                this._reportBulkFinalizationProgress(checkpointIndex, total);
            }, summary);
            this._progressData.index = this._progressData.count;
            try {
                this._progress();
            } catch (error) {
                // Once publication succeeded, a progress sink cannot turn the
                // committed dictionary back into an import failure.
                if (importSession.state !== 'published') {
                    importSession.recordFailure(error);
                } else {
                    importSession.recordWarning(error);
                }
            }
            const bulkFinalizationPhaseDetails = {ok: !importSession.failed};
            if (bulkFinalizationDetails !== null) {
                Object.assign(bulkFinalizationPhaseDetails, bulkFinalizationDetails);
            }
            recordPhaseTiming('bulk-finalization', tBulkFinalizationStart, bulkFinalizationPhaseDetails);
            if (!importSession.failed) {
                recordPhaseTiming('write-summary', Date.now(), {
                    ok: true,
                    fusedWithBulkFinalization: true,
                });
                recordPhaseTiming('post-finalization-integrity-sample', Date.now(), {
                    skipped: true,
                    reason: 'transaction-commit-completed',
                    termCount: counts.terms.total,
                });
            }
            dictionaryDatabase.setImportDebugLogging(false);
        }

        // Cancellation is checked before finalization above. Once the atomic
        // publication succeeds, report that committed result rather than a
        // cancellation failure for a dictionary which is already persisted.
        if (importSession.failed) {
            await importSession.cleanupIncompleteSummary();
            return {
                result: null,
                errors,
                debug: {phaseTimings},
                outcome: importSession.outcome,
            };
        }

        this._logImport(`import done ${Date.now() - tImportStart}ms terms=${counts.terms.total} media=${counts.media.total}`);

        try {
            this._progress();
        } catch (error) {
            // Publication is already durable; progress delivery is best effort.
            importSession.recordWarning(error);
        }
        return {
            result: summary,
            errors,
            debug: {phaseTimings},
            outcome: importSession.outcome,
        };
    }

    /**
     * Delivers best-effort progress while the database owns the commit boundary.
     * A progress sink failure must not abort an otherwise valid publication.
     * @param {number} checkpointIndex
     * @param {number} total
     */
    _reportBulkFinalizationProgress(checkpointIndex, total) {
        this._progressData.index = Math.max(1, Math.floor((checkpointIndex / total) * this._progressData.count));
        this._progress();
        this._logImport(`bulk finalization ${checkpointIndex}/${total}`);
    }

    /**
     * @param {ArrayBuffer|Blob} archiveContent
     * @returns {Promise<{fileMap: import('dictionary-importer').ArchiveFileMap, zipReader: import('@zip.js/zip.js').ZipReader<import('@zip.js/zip.js').BlobReader|import('@zip.js/zip.js').Uint8ArrayReader>, catalog: string}>}
     * @throws {Error}
     */
    async _getFilesFromArchive(archiveContent) {
        const zipFileReader = (
            archiveContent instanceof Blob ?
                new BlobReader(archiveContent) :
                new Uint8ArrayReader(new Uint8Array(archiveContent))
        );
        const zipReader = /** @type {import('@zip.js/zip.js').ZipReader<import('@zip.js/zip.js').BlobReader|import('@zip.js/zip.js').Uint8ArrayReader>} */ (new ZipReader(zipFileReader));
        try {
            if (archiveContent instanceof Blob) {
                const activeReader = this._activeRawZipPayloadReader;
                /** @type {RawZipPayloadReader|null} */
                let rawReader = (activeReader !== null && activeReader.matchesArchive(archiveContent)) ?
                    activeReader :
                    null;
                const textDecoder = new TextDecoder();
                /** @type {Promise<Map<string, import('@zip.js/zip.js').Entry>>|null} */
                let fallback = null;
                /**
                 * @this {import('./dense-zip-directory.js').DenseZipEntry}
                 * @param {import('@zip.js/zip.js').Writer<unknown>|import('@zip.js/zip.js').WritableWriter} writer
                 * @param {import('@zip.js/zip.js').EntryGetDataOptions} [options]
                 * @returns {Promise<unknown>}
                 */
                const getData = async function getDenseEntryData(writer, options = {}) {
                    if (
                        this.compressedSize <= INLINE_TEXT_ENTRY_MAX_BYTES &&
                        this.uncompressedSize <= INLINE_TEXT_ENTRY_MAX_BYTES &&
                        (writer instanceof TextWriter || writer instanceof Uint8ArrayWriter)
                    ) {
                        const signal = options.signal ?? new AbortController().signal;
                        rawReader ??= new RawZipPayloadReader(archiveContent);
                        const bytes = await rawReader.read(this, signal, false, true);
                        let sourceBytes = await tryDecodeSmallDenseZipEntry(this, bytes);
                        if (sourceBytes === null) {
                            const decoded = await inflateCompressedZipMediaBatchWasm([{...this, bytes}]);
                            sourceBytes = decoded.sources[0];
                        }
                        signal.throwIfAborted();
                        return writer instanceof TextWriter ? textDecoder.decode(sourceBytes) : sourceBytes;
                    }
                    fallback ??= zipReader.getEntries().then((all) => new Map(all.map((entry) => [entry.filename, entry])));
                    const entry = (await fallback).get(this.filename);
                    if (typeof entry?.getData !== 'function') {
                        throw new Error(`Cannot read ${this.filename}`);
                    }
                    return await entry.getData(writer, options);
                };
                const fileMap = await readDenseZipFileMap(archiveContent, getData, () => this._throwIfCancelled(), {
                    allowSmallArchive: true,
                    compileWasmModule: compileTermBankWasmModule,
                });
                if (fileMap !== null) {
                    return {fileMap, zipReader, catalog: 'dense-zip'};
                }
            }
            const zipEntries = await zipReader.getEntries();
            const fileMap = this._createArchiveFileMap(zipEntries);
            return {fileMap, zipReader, catalog: 'zip.js'};
        } catch (e) {
            try {
                await zipReader.close();
            } catch (_) {
                // Preserve the archive validation/read error.
            }
            throw e;
        }
    }

    /**
     * @param {import('@zip.js/zip.js').Entry[]} zipEntries
     * @returns {import('dictionary-importer').ArchiveFileMap}
     * @throws {Error} If the archive contains duplicate normalized filenames.
     */
    _createArchiveFileMap(zipEntries) {
        /** @type {import('dictionary-importer').ArchiveFileMap} */
        const fileMap = new Map();
        const actualFilenames = new Set();
        for (const entry of zipEntries) {
            if (actualFilenames.has(entry.filename)) {
                throw new Error(`Duplicate archive filename: '${entry.filename}'`);
            }
            actualFilenames.add(entry.filename);
            if (fileMap.has(entry.filename)) {
                throw new Error(`Ambiguous archive filename: '${entry.filename}'`);
            }
            fileMap.set(entry.filename, entry);
            const utf8Alias = getArchiveEntryUtf8Alias(entry);
            if (typeof utf8Alias === 'string') {
                if (isDictionaryArchiveDataFilename(entry.filename) || isDictionaryArchiveDataFilename(utf8Alias)) {
                    throw new Error(`Ambiguous archive filename: '${utf8Alias}'`);
                }
                if (fileMap.has(utf8Alias)) {
                    throw new Error(`Ambiguous archive filename: '${utf8Alias}'`);
                }
                fileMap.set(utf8Alias, entry);
            }
        }
        return fileMap;
    }

    /**
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @returns {?string}
     */
    _findRedundantDirectories(fileMap) {
        let indexPath = '';
        for (const filename of fileMap.keys()) {
            if (filename.replace(/.*\//, '') === INDEX_FILE_NAME) {
                indexPath = filename;
            }
        }
        const redundantDirectoriesRegex = new RegExp(`.*(?=${INDEX_FILE_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`);
        const redundantDirectories = indexPath.match(redundantDirectoriesRegex);
        return redundantDirectories ? redundantDirectories[0] : null;
    }

    /**
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @returns {Promise<import('dictionary-data').Index>}
     * @throws {Error}
     */
    async _readAndValidateIndex(fileMap) {
        const indexFile = fileMap.get(INDEX_FILE_NAME);
        if (typeof indexFile === 'undefined') {
            const redundantDirectories = this._findRedundantDirectories(fileMap);
            if (redundantDirectories) {
                throw new Error('Dictionary index found nested in redundant directories: "' + redundantDirectories + '" when it must be in the archive\'s root directory');
            }
            throw new Error('No dictionary index found in archive');
        }
        const indexFile2 = /** @type {import('@zip.js/zip.js').Entry} */ (indexFile);

        const indexContent = await this._getData(indexFile2, new TextWriter());
        const index = /** @type {unknown} */ (parseJson(indexContent));
        if (!isDictionaryIndex(index)) {
            throw new Error('Invalid dictionary index');
        }
        const validIndex = index;
        const version = typeof validIndex.format === 'number' ? validIndex.format : validIndex.version;
        if (!SUPPORTED_INDEX_VERSIONS.has(/** @type {number} */ (version))) {
            throw new Error(`Unsupported dictionary format version: ${String(version)}`);
        }
        validIndex.version = version;
        return validIndex;
    }

    /**
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @returns {boolean}
     */
    _archiveHasImageMediaFiles(fileMap) {
        if (fileMap instanceof DenseZipFileMap) {
            return fileMap.someKey((fileName) => getImageMediaTypeFromFileName(fileName) !== null);
        }
        for (const fileName of fileMap.keys()) {
            if (getImageMediaTypeFromFileName(fileName) !== null) {
                return true;
            }
        }
        return false;
    }

    /**
     * @returns {import('dictionary-importer').ProgressData}
     */
    _createProgressData() {
        return {
            index: 0,
            count: 0,
        };
    }

    /** */
    _progressReset() {
        this._progressData = this._createProgressData();
        this._lastProgressTimestamp = 0;
        this._lastProgressIndex = Number.NaN;
        this._lastProgressCount = Number.NaN;
        this._progress(true);
    }

    /**
     * @param {number} count
     * @param {boolean} [advanceStep]
     */
    _progressNextStep(count, advanceStep = true) {
        this._progressData.index = 0;
        this._progressData.count = count;
        this._progress(advanceStep);
    }

    /**
     * @param {number} intervalMs
     */
    _setProgressInterval(intervalMs) {
        const normalizedIntervalMs = Number.isFinite(intervalMs) ? Math.max(50, Math.trunc(intervalMs)) : this._progressMinIntervalMs;
        this._progressMinIntervalMs = normalizedIntervalMs;
    }

    /**
     * @param {boolean} nextStep
     * @throws {Error} If the import was cancelled.
     */
    _progress(nextStep = false) {
        this._throwIfCancelled();
        const {index, count} = this._progressData;
        if (!nextStep && index === this._lastProgressIndex && count === this._lastProgressCount) {
            return;
        }
        const now = Date.now();
        if (!nextStep && (now - this._lastProgressTimestamp) < this._progressMinIntervalMs) {
            return;
        }
        this._lastProgressTimestamp = now;
        this._lastProgressIndex = index;
        this._lastProgressCount = count;
        try {
            this._onProgress({...this._progressData, nextStep});
        } catch (_) {
            // Progress delivery is best effort. Cancellation uses _isCancelled.
        }
    }

    /**
     * @throws {Error} If the import was cancelled.
     */
    _throwIfCancelled() {
        if (!this._ignoreCancellation && this._isCancelled()) {
            throw new Error('Dictionary import was cancelled');
        }
    }

    /**
     * @param {string} message
     */
    _logImport(message) {
        if (!this._debugImportLogging) {
            return;
        }
        // eslint-disable-next-line no-console
        console.log(`[manabitan-import] ${message}`);
    }

    /**
     * @param {string} dictionaryTitle
     * @param {number} version
     * @param {import('dictionary-data').Index} index
     * @param {import('dictionary-importer').SummaryDetails} details
     * @returns {import('dictionary-importer').Summary}
     * @throws {Error}
     */
    _createSummary(dictionaryTitle, version, index, details) {
        const indexSequenced = index.sequenced;
        const {prefixWildcardsSupported, counts, styles, importSuccess} = details;
        /** @type {import('dictionary-importer').Summary} */
        const summary = {
            title: dictionaryTitle,
            termRecordStorageName: dictionaryTitle,
            revision: index.revision,
            sequenced: typeof indexSequenced === 'boolean' && indexSequenced,
            version,
            importDate: Date.now(),
            prefixWildcardsSupported,
            counts,
            styles,
            importSuccess,
        };

        const {minimumYomitanVersion, author, url, description, attribution, frequencyMode, isUpdatable, sourceLanguage, targetLanguage} = index;
        if (typeof minimumYomitanVersion === 'string') {
            if (details.yomitanVersion === '0.0.0.0') {
                // Running a development version of Yomitan
            } else if (isBelowMinimumVersion(details.yomitanVersion, minimumYomitanVersion)) {
                throw new Error(`Dictionary is incompatible with this version of Yomitan (${details.yomitanVersion}; minimum required: ${minimumYomitanVersion})`);
            }
            summary.minimumYomitanVersion = minimumYomitanVersion;
        }
        if (typeof author === 'string') { summary.author = author; }
        if (typeof url === 'string') { summary.url = url; }
        if (typeof description === 'string') { summary.description = description; }
        if (typeof attribution === 'string') { summary.attribution = attribution; }
        if (typeof frequencyMode === 'string') { summary.frequencyMode = frequencyMode; }
        if (typeof sourceLanguage === 'string') { summary.sourceLanguage = sourceLanguage; }
        if (typeof targetLanguage === 'string') { summary.targetLanguage = targetLanguage; }
        if (typeof isUpdatable === 'boolean') {
            const {indexUrl, downloadUrl} = index;
            if (!isUpdatable || !isDictionaryUpdateUrl(indexUrl) || !isDictionaryUpdateUrl(downloadUrl)) {
                throw new Error('Invalid index data for updatable dictionary');
            }
            summary.isUpdatable = isUpdatable;
            summary.indexUrl = indexUrl;
            summary.downloadUrl = downloadUrl;
        }
        return summary;
    }

    /**
     * @param {string} css
     * @returns {Error[]}
     */
    _validateCss(css) {
        return css ? [] : [new Error('No styles found')];
    }

    /**
     * @param {import('dictionary-data').TermGlossaryText|import('dictionary-data').TermGlossaryImage|import('dictionary-data').TermGlossaryStructuredContent} data
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     * @param {import('dictionary-importer').ImportRequirement[]} requirements
     * @returns {import('dictionary-data').TermGlossary}
     * @throws {Error}
     */
    _formatDictionaryTermGlossaryObject(data, entry, requirements) {
        switch (data.type) {
            case 'text':
                return data.text;
            case 'image':
                return this._formatDictionaryTermGlossaryImage(data, entry, requirements);
            case 'structured-content':
                return this._formatStructuredContent(data, entry, requirements);
            default:
                throw new Error(`Unhandled data type: ${/** @type {import('core').SerializableObject} */ (data).type}`);
        }
    }

    /**
     * @param {import('dictionary-data').TermGlossaryImage} data
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     * @param {import('dictionary-importer').ImportRequirement[]} requirements
     * @returns {import('dictionary-data').TermGlossaryImage}
     */
    _formatDictionaryTermGlossaryImage(data, entry, requirements) {
        if (this._skipMediaImport) {
            return {
                ...data,
                type: 'image',
            };
        }
        /** @type {import('dictionary-data').TermGlossaryImage} */
        const target = {
            type: 'image',
            path: '', // Will be populated during requirement resolution
        };
        requirements.push({type: 'image', target, source: data, entry});
        return target;
    }

    /**
     * @param {import('dictionary-data').TermGlossaryStructuredContent} data
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     * @param {import('dictionary-importer').ImportRequirement[]} requirements
     * @returns {import('dictionary-data').TermGlossaryStructuredContent}
     */
    _formatStructuredContent(data, entry, requirements) {
        if (this._skipMediaImport) {
            return data;
        }
        const content = this._prepareStructuredContent(data.content, entry, requirements);
        return {
            type: 'structured-content',
            content,
        };
    }

    /**
     * Read semantic image references from rows already selected by the media hint.
     * @param {{glossaryJson?: string, glossaryJsonBytes?: Uint8Array}} row
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     * @param {import('dictionary-importer').ImportRequirement[]} requirements
     * @returns {boolean}
     */
    _tryAddFastMediaRequirementsFromFastRow(row, entry, requirements) {
        const paths = tryCollectStrictGlossaryImagePaths(this._getFastRowGlossaryJson(row));
        if (paths === null || paths.length === 0) { return false; }
        for (const path of paths) {
            this._addFastMediaRequirement(path, entry, requirements);
        }
        return true;
    }

    /**
     * @param {string} path
     * @param {import('dictionary-importer').MediaImportEntry} entry
     * @param {import('dictionary-importer').ImportRequirement[]} requirements
     */
    _addFastMediaRequirement(path, entry, requirements) {
        requirements.push({
            type: 'image-reference',
            source: {path},
            entry,
        });
    }

    /**
     * Keep diagnostic keys in one owned arena per projected chunk. Successful
     * image imports need neither decoded headwords nor one retained buffer per
     * key. Copying the exact key bytes also releases borrowed source/WASM views.
     * @param {DirectTermChunk & {mediaRows: Array<{index: number, row: ParsedTermBankChunkRow, imagePaths?: string[]}>}} chunk
     * @returns {import('dictionary-importer').MediaImportDiagnosticKeys|null}
     * @throws {TermBankWasmResourceError} If key offsets would exceed the arena's index width.
     */
    _createMediaReferenceDiagnostics(chunk) {
        /** @type {Array<string|Uint8Array>} */
        const keys = [];
        const keyBytes = (/** @type {string} */ value, /** @type {Uint8Array|undefined} */ bytes) => (
            value.length > 0 || typeof bytes === 'undefined' ? value : bytes
        );
        let byteLength = 0;
        for (const {index, row, imagePaths} of chunk.mediaRows) {
            if (typeof imagePaths === 'undefined') { continue; }
            const expression = keyBytes(row.expression, row.expressionBytes ?? chunk.expressionBytesList[index]);
            const reading = chunk.readingEqualsExpressionList[index] === 1 ?
                expression :
                keyBytes(row.reading, row.readingBytes ?? chunk.readingBytesList[index]);
            keys.push(expression, reading);
            if (typeof expression !== 'string') { byteLength += expression.byteLength; }
            if (reading !== expression && typeof reading !== 'string') { byteLength += reading.byteLength; }
        }
        if (keys.length === 0) { return null; }
        if (!Number.isSafeInteger(byteLength) || byteLength > 0xffffffff) {
            throw new TermBankWasmResourceError('Media diagnostic keys exceed their offset budget');
        }
        return copyMediaDiagnosticKeys(keys, byteLength);
    }

    /**
     * @param {import('structured-content').Content} content
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     * @param {import('dictionary-importer').ImportRequirement[]} requirements
     * @returns {import('structured-content').Content}
     */
    _prepareStructuredContent(content, entry, requirements) {
        if (typeof content === 'string' || !(typeof content === 'object' && content !== null)) {
            return content;
        }
        if (Array.isArray(content)) {
            for (let i = 0, ii = content.length; i < ii; ++i) {
                content[i] = this._prepareStructuredContent(content[i], entry, requirements);
            }
            return content;
        }
        const {tag} = content;
        switch (tag) {
            case 'img':
                return this._prepareStructuredContentImage(content, entry, requirements);
        }
        const childContent = content.content;
        if (typeof childContent !== 'undefined') {
            content.content = this._prepareStructuredContent(childContent, entry, requirements);
        }
        return content;
    }

    /**
     * @param {import('structured-content').ImageElement} content
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     * @param {import('dictionary-importer').ImportRequirement[]} requirements
     * @returns {import('structured-content').ImageElement}
     */
    _prepareStructuredContentImage(content, entry, requirements) {
        if (this._skipMediaImport) {
            return {...content};
        }
        /** @type {import('structured-content').ImageElement} */
        const target = {
            tag: 'img',
            path: '', // Will be populated during requirement resolution
        };
        requirements.push({type: 'structured-content-image', target, source: content, entry});
        return target;
    }

    /**
     * @param {import('dictionary-importer').ImportRequirement[]} requirements
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @param {Map<string, Uint8Array>} [rawMediaBytesByPath]
     * @returns {Promise<{media: import('dictionary-database').MediaDataArrayBufferContent[]}>}
     */
    async _resolveAsyncRequirements(requirements, fileMap, rawMediaBytesByPath = void 0) {
        /** @type {Map<string, import('dictionary-database').MediaDataArrayBufferContent>} */
        const media = new Map();
        /** @type {import('dictionary-importer').ImportRequirementContext} */
        const context = {fileMap, media, ...(typeof rawMediaBytesByPath === 'undefined' ? {} : {rawMediaBytesByPath})};

        await this._runWithConcurrencyLimit(requirements, this._mediaResolutionConcurrency, async (requirement) => {
            await this._resolveAsyncRequirement(context, requirement);
        });

        return {
            media: [...media.values()],
        };
    }

    /**
     * No-metadata targets are already assigned before term serialization. Keep
     * only the path and diagnostic text until the later media drain, so neither
     * a full glossary nor its parser-backed content stays alive through here.
     * @param {import('dictionary-importer').ImportRequirement} requirement
     * @returns {import('dictionary-importer').DeferredMediaImportRequirement}
     */
    _createDeferredMediaRequirement({type, source: {path}, entry}) {
        const {dictionary} = entry;
        if ('diagnosticKeys' in entry) {
            const {diagnosticKeys, diagnosticIndex} = entry;
            return {type, source: {path}, dictionary, diagnosticKeys, diagnosticIndex};
        }
        const {expression, reading} = entry;
        return {type, source: {path}, dictionary, expression, reading};
    }

    /**
     * Resolve and store bounded media batches in order. One raw ZIP read
     * may overlap the preceding batch’s write.
     * @param {import('dictionary-importer').DeferredMediaImportRequirement[]} requirements
     * @param {import('dictionary-database').MediaDataArrayBufferContent[]} prefetched
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @param {(media: import('dictionary-database').MediaDataArrayBufferContent[], processed: number, total: number, rawDirectItems?: Array<{dictionary: string, path: string, mediaType: string, bytes: Uint8Array}>) => Promise<void>} writeMedia
     * @param {RawZipPayloadReader|null} [rawZipPayloadReader]
     * @param {{mediaZipBatchReadMs: number, mediaZipBatchInflateMs: number, mediaZipBatchCount: number, mediaZipBatchEntryCount: number, mediaZipBatchRangeBytes: number, mediaZipBatchCompressedBytes: number, mediaZipBatchUncompressedBytes: number}|null} [mediaMetrics]
     * @param {boolean} [allowDirectRawMedia]
     * @returns {Promise<number>}
     */
    async _importDeferredMediaRequirements(requirements, prefetched, fileMap, writeMedia, rawZipPayloadReader = null, mediaMetrics = null, allowDirectRawMedia = false) {
        const maxBatchEntries = RAW_ZIP_BATCH_MAX_FILES;
        const maxBatchBytes = 4 * 1024 * 1024;
        const total = requirements.length + prefetched.length;
        let processed = 0;
        let mediaCount = 0;
        for (let start = 0; start < prefetched.length; start += maxBatchEntries) {
            this._throwIfCancelled();
            const media = prefetched.slice(start, start + maxBatchEntries);
            processed += media.length;
            await writeMedia(media, processed, total);
            mediaCount += media.length;
        }
        prefetched.length = 0;
        // Order requirements by archive offset only when archived entries are
        // actually out of order so rawZipPayloadReader.readBatch coalesces
        // adjacent images without disturbing already-ordered or inline entries.
        let orderedRequirements = requirements;
        if (requirements.length > 1 && rawZipPayloadReader !== null && rawZipPayloadReader.supportsBatchReads()) {
            let needsReorder = false;
            let prevOffset = -1;
            for (let i = 0; i < requirements.length; ++i) {
                const file = fileMap.get(requirements[i].source.path);
                const rawOffset = typeof file === 'undefined' ? void 0 : /** @type {unknown} */ (Reflect.get(file, 'offset'));
                if (typeof rawOffset === 'number' && Number.isSafeInteger(rawOffset) && rawOffset >= 0) {
                    if (rawOffset < prevOffset) {
                        needsReorder = true;
                        break;
                    }
                    prevOffset = rawOffset;
                }
            }
            if (needsReorder) {
                orderedRequirements = requirements.map((requirement, index) => {
                    const file = fileMap.get(requirement.source.path);
                    const rawOffset = typeof file === 'undefined' ? void 0 : /** @type {unknown} */ (Reflect.get(file, 'offset'));
                    const offset = typeof rawOffset === 'number' && Number.isSafeInteger(rawOffset) && rawOffset >= 0 ?
                        rawOffset :
                        Number.MAX_SAFE_INTEGER;
                    return {requirement, offset, index};
                }).sort((a, b) => (a.offset !== b.offset ? a.offset - b.offset : a.index - b.index)).map((item) => item.requirement);
            }
        }
        const controller = new AbortController();
        const prepareBatch = async (/** @type {number} */ start) => {
            this._throwIfCancelled();
            let end = start;
            let batchBytes = 0;
            while (end < orderedRequirements.length && end - start < maxBatchEntries) {
                const requirement = orderedRequirements[end];
                const path = requirement.source.path;
                const file = fileMap.get(path);
                const size = /** @type {unknown} */ (typeof file === 'undefined' ? void 0 : Reflect.get(file, 'uncompressedSize'));
                const bytes = typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : maxBatchBytes;
                if (end > start && batchBytes + bytes > maxBatchBytes) { break; }
                batchBytes += bytes;
                ++end;
            }
            const batchRequirements = orderedRequirements.slice(start, end);
            if (rawZipPayloadReader !== null && rawZipPayloadReader.supportsBatchReads() && batchBytes <= maxBatchBytes) {
                /** @type {Map<string, import('dictionary-importer').ImportFileEntry>} */
                const filesByPath = new Map();
                /** @type {Map<import('@zip.js/zip.js').Entry, string>} */
                const pathByFile = new Map();
                for (const requirement of batchRequirements) {
                    if (requirement.type !== 'image' && requirement.type !== 'structured-content-image' && requirement.type !== 'image-reference') { continue; }
                    const path = requirement.source.path;
                    if (
                        filesByPath.has(path) ||
                        this._imageMetadataByPath.has(path) ||
                        this._pendingImageMediaByPath.has(path) ||
                        getImageMediaTypeFromFileName(path) === null
                    ) {
                        continue;
                    }
                    const file = fileMap.get(path);
                    if (typeof file === 'undefined' || Reflect.has(file, 'bytes')) { continue; }
                    filesByPath.set(path, file);
                    pathByFile.set(/** @type {import('@zip.js/zip.js').Entry} */ (file), path);
                }
                const files = [...filesByPath.values()];
                let compressedBudget = 0;
                for (const file of files) {
                    const size = /** @type {unknown} */ (Reflect.get(file, 'compressedSize'));
                    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
                        compressedBudget = maxBatchBytes + 1;
                        break;
                    }
                    compressedBudget += size;
                    if (compressedBudget > maxBatchBytes) { break; }
                }
                if (files.length > 0 && compressedBudget <= maxBatchBytes) {
                    this._throwIfCancelled();
                    const readStart = Date.now();
                    const rawBatch = await rawZipPayloadReader.readBatch(
                        /** @type {import('@zip.js/zip.js').Entry[]} */ (files),
                        controller.signal,
                        () => !this._ignoreCancellation && this._isCancelled(),
                        'cached-media',
                    );
                    if (rawBatch !== null && rawBatch.sources.length === files.length) {
                        this._throwIfCancelled();
                        if (mediaMetrics !== null) {
                            mediaMetrics.mediaZipBatchReadMs += Math.max(0, Date.now() - readStart);
                            mediaMetrics.mediaZipBatchCount += rawBatch.rangeReadCount;
                            mediaMetrics.mediaZipBatchEntryCount += rawBatch.sources.length;
                            mediaMetrics.mediaZipBatchRangeBytes += rawBatch.rangeReadBytes;
                        }
                        return {batchRequirements, end, rawBatch, pathByFile};
                    }
                }
            }
            return {batchRequirements, end, rawBatch: null, pathByFile: null};
        };

        let pending = orderedRequirements.length === 0 ? null : prepareBatch(0);
        /** @type {Promise<void>|null} */
        let pendingWrite = null;
        /** @type {unknown} */
        let pendingWriteError = null;
        let hasPendingWriteError = false;
        let start = 0;
        try {
            while (pending !== null) {
                let batch;
                try {
                    batch = await pending;
                } catch (error) {
                    if (hasPendingWriteError) { throw pendingWriteError; }
                    throw error;
                }
                if (hasPendingWriteError) { throw pendingWriteError; }
                const {batchRequirements, end, rawBatch, pathByFile} = batch;
                this._throwIfCancelled();
                /** @type {Map<string, Uint8Array>|undefined} */
                let rawMediaBytesByPath;
                if (rawBatch !== null && pathByFile !== null) {
                    const inflateStart = Date.now();
                    const inflated = await inflateCompressedZipMediaBatchWasm(rawBatch.sources);
                    this._throwIfCancelled();
                    rawMediaBytesByPath = new Map();
                    for (let i = 0; i < rawBatch.sources.length; ++i) {
                        const source = rawBatch.sources[i];
                        const path = pathByFile.get(/** @type {import('@zip.js/zip.js').Entry} */ (source.file));
                        if (typeof path !== 'undefined') { rawMediaBytesByPath.set(path, inflated.sources[i]); }
                    }
                    if (mediaMetrics !== null) {
                        mediaMetrics.mediaZipBatchInflateMs += Math.max(0, Date.now() - inflateStart);
                        mediaMetrics.mediaZipBatchCompressedBytes += inflated.compressedBytes;
                        mediaMetrics.mediaZipBatchUncompressedBytes += inflated.uncompressedBytes;
                    }
                }
                /** @type {Array<{dictionary: string, path: string, mediaType: string, bytes: Uint8Array}>} */
                const rawDirectItems = [];
                /** @type {import('dictionary-importer').DeferredMediaImportRequirement[]} */
                let fallbackRequirements = batchRequirements;
                if (allowDirectRawMedia && this._skipImageMetadata && typeof rawMediaBytesByPath !== 'undefined') {
                    fallbackRequirements = [];
                    for (const requirement of batchRequirements) {
                        if (requirement.type !== 'image' && requirement.type !== 'structured-content-image' && requirement.type !== 'image-reference') {
                            fallbackRequirements.push(requirement);
                            continue;
                        }
                        const path = requirement.source.path;
                        if (this._imageMetadataByPath.has(path)) { continue; }
                        if (this._pendingImageMediaByPath.has(path)) {
                            fallbackRequirements.push(requirement);
                            continue;
                        }
                        const rawBytes = rawMediaBytesByPath.get(path);
                        const mediaType = getImageMediaTypeFromFileName(path);
                        if (typeof rawBytes !== 'undefined' && rawBytes.byteLength > 0 && mediaType !== null) {
                            this._imageMetadataByPath.set(path, {mediaType, width: 0, height: 0});
                            rawDirectItems.push({dictionary: requirement.dictionary, path, mediaType, bytes: rawBytes});
                        } else {
                            fallbackRequirements.push(requirement);
                        }
                    }
                }
                /** @type {Map<string, import('dictionary-database').MediaDataArrayBufferContent>} */
                const mediaByPath = new Map();
                if (fallbackRequirements.length > 0) {
                    /** @type {import('dictionary-importer').ImportRequirementContext} */
                    const context = {fileMap, media: mediaByPath, ...(typeof rawMediaBytesByPath === 'undefined' ? {} : {rawMediaBytesByPath})};
                    await this._runWithConcurrencyLimit(fallbackRequirements, this._mediaResolutionConcurrency, async (requirement) => {
                        await this._getImageMedia(context, requirement.source.path, requirement);
                    });
                    this._throwIfCancelled();
                }
                const media = [...mediaByPath.values()];
                processed += end - start;
                if (hasPendingWriteError) { throw pendingWriteError; }
                // Wait for any previous write before starting the next write, while
                // launching the next ZIP read immediately so I/O overlaps with OPFS writes.
                pending = end < orderedRequirements.length ? prepareBatch(end) : null;
                void pending?.catch(() => {});
                if (pendingWrite !== null) {
                    await pendingWrite;
                    pendingWrite = null;
                }
                this._throwIfCancelled();
                const batchProcessed = processed;
                /** @type {Promise<void>} */
                let writePromise;
                try {
                    writePromise = Promise.resolve(writeMedia(media, batchProcessed, total, rawDirectItems));
                } catch (error) {
                    writePromise = Promise.reject(error);
                }
                pendingWrite = writePromise.catch((error) => {
                    if (!hasPendingWriteError) {
                        hasPendingWriteError = true;
                        pendingWriteError = error;
                        controller.abort();
                    }
                    throw error;
                });
                void pendingWrite.catch(() => {});
                mediaCount += media.length + rawDirectItems.length;
                start = end;
            }
            if (pendingWrite !== null) {
                await pendingWrite;
                pendingWrite = null;
            }
        } finally {
            // Blob reads themselves cannot be cancelled mid-flight. Join
            // the lookahead before the import session can close the archive.
            controller.abort();
            await pending?.catch(() => {});
            await pendingWrite?.catch(() => {});
        }
        return mediaCount;
    }

    /**
     * Appends packed raw media bytes into external OPFS storage and inserts manifest rows.
     * @param {import('./dictionary-database.js').DictionaryDatabase} dictionaryDatabase
     * @param {Array<{dictionary: string, path: string, mediaType: string, width: number, height: number, bytes: Uint8Array, compressionMethod?: number, uncompressedLength?: number}>} items
     * @param {(() => boolean)|null} [shouldAbort=null]
     * @returns {Promise<boolean>}
     */
    async _writeExternalMediaRows(dictionaryDatabase, items, shouldAbort = null) {
        let totalBytes = 0;
        for (const item of items) { totalBytes += item.bytes.byteLength; }
        if (totalBytes <= 0) { return false; }
        if (shouldAbort?.()) { return false; }
        const packed = new Uint8Array(totalBytes);
        let offset = 0;
        for (const item of items) {
            packed.set(item.bytes, offset);
            offset += item.bytes.byteLength;
        }
        const span = await dictionaryDatabase.appendMediaContentBytes(packed, {omitOverlay: true, transferOwnedChunks: true});
        if (shouldAbort?.()) { return false; }
        let relOffset = 0;
        const externalRows = items.map((item) => {
            const byteLength = item.bytes.byteLength;
            const compressionMethod = typeof item.compressionMethod === 'number' ? item.compressionMethod : ZIP_COMPRESSION_METHOD_STORE;
            const uncompressedLength = typeof item.uncompressedLength === 'number' ? item.uncompressedLength : byteLength;
            const row = {
                dictionary: item.dictionary,
                path: item.path,
                mediaType: item.mediaType,
                width: item.width,
                height: item.height,
                content: EMPTY_MEDIA_ARRAY_BUFFER,
                contentOffset: byteLength > 0 ? span.offset + relOffset : 0,
                contentLength: byteLength,
                contentCompressionMethod: compressionMethod,
                contentUncompressedLength: uncompressedLength,
            };
            relOffset += byteLength;
            return row;
        });
        await dictionaryDatabase.bulkAddExternalMediaRows(externalRows);
        return true;
    }

    /**
     * Imports a pre-validated contiguous ZIP image span directly into external OPFS
     * media storage while preserving DEFLATE payloads. Returns null to fall back cleanly
     * if any required path is missing or external media methods are unavailable.
     * @param {import('./dictionary-database.js').DictionaryDatabase} dictionaryDatabase
     * @param {string} dictionaryTitle
     * @param {import('./source-zip-media-preparation.js').SpeculativeExternalSourceMedia} externalPackedCandidate
     * @param {import('dictionary-importer').DeferredMediaImportRequirement[]} requirements
     * @returns {Promise<{rowCount: number, writeMs: number}|null>}
     */
    async _tryImportExternalPackedSourceMedia(dictionaryDatabase, dictionaryTitle, externalPackedCandidate, requirements) {
        if (
            typeof dictionaryDatabase.appendMediaContentBlob !== 'function' ||
            typeof dictionaryDatabase.bulkAddExternalMediaManifestRows !== 'function' ||
            typeof dictionaryDatabase.flushMediaContentImportWrites !== 'function'
        ) {
            return null;
        }
        /** @type {Map<string, number>} */
        const indexByPath = new Map();
        const {filenames, packedOffsets, packedLengths, uncompressedLengths, compressionMethods, blob} = externalPackedCandidate;
        for (let i = 0; i < filenames.length; ++i) {
            indexByPath.set(filenames[i], i);
        }
        /** @type {Array<{path: string, mediaType: string, packedOffset: number, packedLength: number, compressionMethod: number, uncompressedLength: number}>} */
        const manifestItems = [];
        /** @type {Set<string>} */
        const seenPaths = new Set();
        for (let i = 0; i < requirements.length; ++i) {
            const requirement = requirements[i];
            if (
                requirement.type !== 'image' &&
                requirement.type !== 'structured-content-image' &&
                requirement.type !== 'image-reference'
            ) {
                return null;
            }
            const path = requirement.source.path;
            if (this._imageMetadataByPath.has(path) || seenPaths.has(path)) { continue; }
            if (this._pendingImageMediaByPath.has(path)) { return null; }
            const idx = indexByPath.get(path);
            const mediaType = getImageMediaTypeFromFileName(path);
            if (typeof idx !== 'number' || mediaType === null) { return null; }
            const packedOffset = packedOffsets[idx];
            const packedLength = packedLengths[idx];
            if (
                !Number.isSafeInteger(packedOffset) ||
                packedOffset < 0 ||
                !Number.isSafeInteger(packedLength) ||
                packedLength < 0 ||
                packedOffset + packedLength > blob.size
            ) {
                return null;
            }
            seenPaths.add(path);
            manifestItems.push({
                path,
                mediaType,
                packedOffset,
                packedLength,
                compressionMethod: compressionMethods[idx],
                uncompressedLength: uncompressedLengths[idx],
            });
        }
        if (manifestItems.length === 0) { return null; }
        const appendStart = Date.now();
        const span = await dictionaryDatabase.appendMediaContentBlob(blob);
        this._throwIfCancelled();
        await dictionaryDatabase.bulkAddExternalMediaManifestRows(
            dictionaryTitle,
            manifestItems,
            span.offset,
            true,
        );
        await dictionaryDatabase.flushMediaContentImportWrites();
        this._throwIfCancelled();
        for (let i = 0; i < manifestItems.length; ++i) {
            const item = manifestItems[i];
            this._imageMetadataByPath.set(item.path, {mediaType: item.mediaType, width: 0, height: 0});
        }
        return {
            rowCount: manifestItems.length,
            writeMs: Math.max(0, Date.now() - appendStart),
        };
    }

    /**
     * MDX conversion materializes images, audio and video, including assets
     * with no term-record image requirement. Import those in bounded batches
     * after term media drains, without rereading already stored images.
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @param {string} dictionaryTitle
     * @param {Array<{path: string}>} artifactMediaEntries Media already imported from artifacts.
     * @param {(media: import('dictionary-database').MediaDataArrayBufferContent[]) => Promise<void>} writeMedia
     * @returns {Promise<void>}
     */
    async _importMdictMediaFiles(fileMap, dictionaryTitle, artifactMediaEntries, writeMedia) {
        const importedPaths = new Set();
        for (const {path} of artifactMediaEntries) {
            if (path.startsWith('mdict-media/')) { importedPaths.add(path); }
        }
        /** @type {import('dictionary-importer').ImportRequirementContext} */
        const context = {fileMap, media: new Map()};
        /** @type {import('dictionary-database').DatabaseTermEntry} */
        const entry = {dictionary: dictionaryTitle, expression: '[MDict media]', reading: '', definitionTags: '', rules: '', score: 0, glossary: EMPTY_TERM_GLOSSARY};
        /** @type {Array<{path: string, mediaType: string|null}>} */
        const paths = [];
        const flush = async () => {
            if (paths.length === 0) { return; }
            await this._runWithConcurrencyLimit(paths, this._mediaResolutionConcurrency, async ({path, mediaType}) => {
                if (mediaType === null) {
                    await this._getImageMedia(context, path, entry);
                    return;
                }
                const file = fileMap.get(path);
                if (typeof file === 'undefined') { throw new Error(`Could not find MDict media: ${path}`); }
                const bytes = await this._getData(file, new Uint8ArrayWriter());
                const content = (
                    bytes.buffer instanceof ArrayBuffer &&
                    bytes.byteOffset === 0 &&
                    bytes.byteLength === bytes.buffer.byteLength
                ) ?
                    bytes.buffer :
                    new Uint8Array(bytes).buffer;
                context.media.set(path, {dictionary: dictionaryTitle, path, mediaType, width: 0, height: 0, content});
            });
            if (this._isCancelled()) { throw new Error('Dictionary import was cancelled'); }
            await writeMedia([...context.media.values()]);
            context.media.clear();
            paths.length = 0;
        };
        const candidatePaths = fileMap instanceof DenseZipFileMap ?
            fileMap.getKeysMatchingPrefixBytes(new TextEncoder().encode('mdict-media/')) :
            fileMap.keys();
        for (const path of candidatePaths) {
            if (!path.startsWith('mdict-media/') || importedPaths.has(path) || this._imageMetadataByPath.has(path)) { continue; }
            const mediaType = /\.txt$/iu.test(path) ?
                'text/plain;charset=utf-8' :
                getVideoMediaTypeFromFileName(path) ?? getAudioMediaTypeFromFileName(path) ?? getFontMediaTypeFromFileName(path);
            if (mediaType === null && getImageMediaTypeFromFileName(path) === null) { continue; }
            paths.push({path, mediaType});
            if (paths.length >= 128) { await flush(); }
        }
        await flush();
    }

    /**
     * @param {import('dictionary-importer').ImportRequirementContext} context
     * @param {import('dictionary-importer').ImportRequirement} requirement
     */
    async _resolveAsyncRequirement(context, requirement) {
        switch (requirement.type) {
            case 'image-reference':
                await this._getImageMedia(context, requirement.source.path, requirement.entry);
                break;
            case 'image':
                await this._resolveDictionaryTermGlossaryImage(
                    context,
                    requirement.target,
                    requirement.source,
                    requirement.entry,
                );
                break;
            case 'structured-content-image':
                await this._resolveStructuredContentImage(
                    context,
                    requirement.target,
                    requirement.source,
                    requirement.entry,
                );
                break;
            default:
                return;
        }
    }

    /**
     * @param {import('dictionary-importer').ImportRequirement} requirement
     * @returns {boolean}
     */
    _tryResolveRequirementFromCachedImageMetadata(requirement) {
        const sourcePath = requirement.source.path;
        const cachedMetadata = this._imageMetadataByPath.get(sourcePath);
        if (typeof cachedMetadata === 'undefined') {
            return false;
        }

        switch (requirement.type) {
            case 'image-reference':
                return true;
            case 'image':
                this._assignResolvedImageData(requirement.target, requirement.source, cachedMetadata.width, cachedMetadata.height);
                return true;
            case 'structured-content-image':
                this._assignResolvedImageData(requirement.target, requirement.source, cachedMetadata.width, cachedMetadata.height);
                if (typeof requirement.source.verticalAlign === 'string') { requirement.target.verticalAlign = requirement.source.verticalAlign; }
                if (typeof requirement.source.border === 'string') { requirement.target.border = requirement.source.border; }
                if (typeof requirement.source.borderRadius === 'string') { requirement.target.borderRadius = requirement.source.borderRadius; }
                if (typeof requirement.source.sizeUnits === 'string') { requirement.target.sizeUnits = requirement.source.sizeUnits; }
                return true;
            default:
                return false;
        }
    }

    /**
     * @param {import('dictionary-importer').ImportRequirement} requirement
     * @returns {void}
     */
    _assignRequirementNoMetadata(requirement) {
        switch (requirement.type) {
            case 'image':
                this._assignResolvedImageData(requirement.target, requirement.source, 0, 0);
                break;
            case 'structured-content-image':
                this._assignResolvedImageData(requirement.target, requirement.source, 0, 0);
                if (typeof requirement.source.verticalAlign === 'string') { requirement.target.verticalAlign = requirement.source.verticalAlign; }
                if (typeof requirement.source.border === 'string') { requirement.target.border = requirement.source.border; }
                if (typeof requirement.source.borderRadius === 'string') { requirement.target.borderRadius = requirement.source.borderRadius; }
                if (typeof requirement.source.sizeUnits === 'string') { requirement.target.sizeUnits = requirement.source.sizeUnits; }
                break;
            default:
                break;
        }
    }

    /**
     * @param {import('dictionary-importer').ImportRequirementContext} context
     * @param {import('dictionary-data').TermGlossaryImage} target
     * @param {import('dictionary-data').TermGlossaryImage} source
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     */
    async _resolveDictionaryTermGlossaryImage(context, target, source, entry) {
        await this._createImageData(context, target, source, entry);
    }

    /**
     * @param {import('dictionary-importer').ImportRequirementContext} context
     * @param {import('structured-content').ImageElement} target
     * @param {import('structured-content').ImageElement} source
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     */
    async _resolveStructuredContentImage(context, target, source, entry) {
        const {
            verticalAlign,
            border,
            borderRadius,
            sizeUnits,
        } = source;
        await this._createImageData(context, target, source, entry);
        if (typeof verticalAlign === 'string') { target.verticalAlign = verticalAlign; }
        if (typeof border === 'string') { target.border = border; }
        if (typeof borderRadius === 'string') { target.borderRadius = borderRadius; }
        if (typeof sizeUnits === 'string') { target.sizeUnits = sizeUnits; }
    }

    /**
     * @param {import('dictionary-importer').ImportRequirementContext} context
     * @param {import('structured-content').ImageElementBase} target
     * @param {import('structured-content').ImageElementBase} source
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     */
    async _createImageData(context, target, source, entry) {
        const {
            path,
        } = source;
        const {width, height} = await this._getImageMedia(context, path, entry);
        this._assignResolvedImageData(target, source, width, height);
    }

    /**
     * @param {import('structured-content').ImageElementBase} target
     * @param {import('structured-content').ImageElementBase} source
     * @param {number} width
     * @param {number} height
     */
    _assignResolvedImageData(target, source, width, height) {
        const {
            data,
            path,
            width: preferredWidth,
            height: preferredHeight,
            title,
            alt,
            description,
            pixelated,
            imageRendering,
            appearance,
            background,
            collapsed,
            collapsible,
        } = source;
        target.path = path;
        target.width = width;
        target.height = height;
        if (typeof data === 'object' && data !== null) { target.data = data; }
        if (typeof preferredWidth === 'number') { target.preferredWidth = preferredWidth; }
        if (typeof preferredHeight === 'number') { target.preferredHeight = preferredHeight; }
        if (typeof title === 'string') { target.title = title; }
        if (typeof alt === 'string') { target.alt = alt; }
        if (typeof description === 'string') { target.description = description; }
        if (typeof pixelated === 'boolean') { target.pixelated = pixelated; }
        if (typeof imageRendering === 'string') { target.imageRendering = imageRendering; }
        if (typeof appearance === 'string') { target.appearance = appearance; }
        if (typeof background === 'boolean') { target.background = background; }
        if (typeof collapsed === 'boolean') { target.collapsed = collapsed; }
        if (typeof collapsible === 'boolean') { target.collapsible = collapsible; }
    }

    /**
     * @param {import('dictionary-importer').ImportRequirementContext} context
     * @param {string} path
     * @param {import('dictionary-importer').MediaImportEntry} entry
     * @returns {Promise<import('dictionary-database').MediaDataArrayBufferContent>}
     */
    async _getImageMedia(context, path, entry) {
        const {media} = context;
        const {dictionary} = entry;

        /**
         * @param {string} message
         * @returns {Error}
         */
        const createError = (message) => {
            let expression;
            let reading;
            if ('diagnosticKeys' in entry) {
                const {bytes, spans, decodedKeys} = entry.diagnosticKeys;
                const index = entry.diagnosticIndex * 4;
                expression = decodedKeys?.get(index / 2) ?? decodeUtf8Bytes(UTF8_FIELD_TEXT_DECODER, bytes.subarray(spans[index], spans[index] + spans[index + 1]));
                reading = decodedKeys?.get(index / 2 + 1) ?? decodeUtf8Bytes(UTF8_FIELD_TEXT_DECODER, bytes.subarray(spans[index + 2], spans[index + 2] + spans[index + 3]));
            } else {
                ({expression, reading} = entry);
            }
            const readingSource = reading.length > 0 ? ` (${reading})` : '';
            return new Error(`${message} at path ${JSON.stringify(path)} for ${expression}${readingSource} in ${dictionary}`);
        };

        // Check if already added
        const mediaData = media.get(path);
        if (typeof mediaData !== 'undefined') {
            if (getFileExtensionFromImageMediaType(mediaData.mediaType) === null) {
                throw createError('Media file is not a valid image');
            }
            return mediaData;
        }
        const pending = this._pendingImageMediaByPath.get(path);
        if (typeof pending !== 'undefined') {
            return await pending;
        }
        const cachedMetadata = this._imageMetadataByPath.get(path);
        if (typeof cachedMetadata !== 'undefined') {
            return {
                dictionary,
                path,
                mediaType: cachedMetadata.mediaType,
                width: cachedMetadata.width,
                height: cachedMetadata.height,
                content: new ArrayBuffer(0),
            };
        }
        const promise = (async () => {
            // Find file in archive
            const file = context.fileMap.get(path);
            if (typeof file === 'undefined') {
                throw createError('Could not find image');
            }

            // Load file content without staging through Blob.
            const rawBytes = context.rawMediaBytesByPath?.get(path);
            const bytes = typeof rawBytes === 'undefined' ?
                await this._getData(file, new Uint8ArrayWriter()) :
                rawBytes;
            let content = (
                bytes.byteOffset === 0 &&
                bytes.byteLength === bytes.buffer.byteLength
            ) ?
                bytes.buffer :
                bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

            const mediaType = getImageMediaTypeFromFileName(path);
            if (mediaType === null) {
                throw createError('Could not determine media type for image');
            }

            let width = 0;
            let height = 0;
            if (!this._skipImageMetadata) {
                // Keep imports resilient when a browser/runtime cannot decode a specific image variant.
                // The media payload can still be stored and resolved later even without dimensions.
                try {
                    ({content, width, height} = await this._mediaLoader.getImageDetails(content, mediaType));
                } catch (_) {
                    width = 0;
                    height = 0;
                }
            }

            const created = {
                dictionary,
                path,
                mediaType,
                width,
                height,
                content,
            };
            this._imageMetadataByPath.set(path, {mediaType, width, height});
            media.set(path, created);
            return created;
        })();
        this._pendingImageMediaByPath.set(path, promise);
        try {
            return await promise;
        } finally {
            this._pendingImageMediaByPath.delete(path);
        }
    }

    /**
     * @template T
     * @param {T[]} items
     * @param {number} concurrency
     * @param {(item: T) => Promise<void>} fn
     * @returns {Promise<void>}
     */
    async _runWithConcurrencyLimit(items, concurrency, fn) {
        if (items.length === 0) {
            return;
        }
        let nextIndex = 0;
        const normalizedConcurrency = Number.isFinite(concurrency) ? Math.max(1, Math.trunc(concurrency)) : 1;
        const workerCount = Math.min(normalizedConcurrency, items.length);
        const noFailure = Symbol();
        /** @type {unknown} */
        let firstFailure = noFailure;
        /** @type {Promise<void>[]} */
        const workers = [];
        for (let i = 0; i < workerCount; ++i) {
            workers.push((async () => {
                while (true) {
                    if (firstFailure !== noFailure) { return; }
                    const index = nextIndex++;
                    if (index >= items.length) {
                        return;
                    }
                    try {
                        await fn(items[index]);
                    } catch (error) {
                        if (firstFailure === noFailure) { firstFailure = error; }
                        return;
                    }
                }
            })());
        }
        await Promise.all(workers);
        if (firstFailure !== noFailure) {
            throw firstFailure;
        }
    }

    /**
     * @param {import('dictionary-data').TermV1} entry
     * @param {string} dictionary
     * @returns {import('dictionary-database').DatabaseTermEntry}
     * @throws {TypeError} If the term-bank row has an invalid shape or field type.
     */
    _convertTermBankEntryV1(entry, dictionary) {
        if (
            !Array.isArray(entry) ||
            entry.length < 5 ||
            typeof entry[0] !== 'string' ||
            typeof entry[1] !== 'string' ||
            !(typeof entry[2] === 'string' || entry[2] === null) ||
            typeof entry[3] !== 'string' ||
            typeof entry[4] !== 'number' ||
            !Number.isFinite(entry[4]) ||
            !entry.slice(5).every((value) => typeof value === 'string')
        ) {
            throw new TypeError('Invalid version 1 term-bank entry');
        }
        let [expression, reading, definitionTags, rules, score, ...glossary] = entry;
        reading = reading.length > 0 ? reading : expression;
        return {expression, reading, definitionTags, rules, score, glossary, dictionary};
    }

    /**
     * @param {import('dictionary-data').TermV3} entry
     * @param {string} dictionary
     * @returns {import('dictionary-database').DatabaseTermEntry}
     * @throws {TypeError} If the term-bank row has an invalid shape or field type.
     */
    _convertTermBankEntryV3(entry, dictionary) {
        if (
            !Array.isArray(entry) ||
            entry.length !== 8 ||
            typeof entry[0] !== 'string' ||
            typeof entry[1] !== 'string' ||
            !(typeof entry[2] === 'string' || entry[2] === null) ||
            typeof entry[3] !== 'string' ||
            typeof entry[4] !== 'number' ||
            !Number.isFinite(entry[4]) ||
            !Array.isArray(entry[5]) ||
            !(entry[6] === null || Number.isSafeInteger(entry[6])) ||
            typeof entry[7] !== 'string'
        ) {
            throw new TypeError('Invalid version 3 term-bank entry');
        }
        // Source validation is independent of media detection and formatting.
        // Native imports check the same required field kinds while scanning;
        // nested structured-content vocabulary stays separate.
        for (const value of entry[5]) {
            if (typeof value !== 'object' || value === null || Array.isArray(value)) { continue; }
            let valid = false;
            switch (value.type) {
                case 'text': valid = typeof value.text === 'string'; break;
                case 'image': valid = typeof value.path === 'string'; break;
                case 'structured-content':
                    valid = typeof value.content === 'string' || (typeof value.content === 'object' && value.content !== null);
                    break;
            }
            if (!valid) { throw new TypeError('Invalid version 3 term glossary object'); }
        }
        let [expression, reading, definitionTags, rules, score, glossary, sequence, termTags] = entry;
        reading = reading.length > 0 ? reading : expression;
        return {expression, reading, definitionTags, rules, score, glossary, sequence, termTags, dictionary};
    }

    /**
     * @param {import('dictionary-database').DatabaseTermEntry[]} termList
     * @param {boolean} enableTermEntryContentDedup
     */
    _prepareTermImportSerialization(termList, enableTermEntryContentDedup) {
        for (const entry of termList) {
            this._prepareTermEntrySerialization(entry, enableTermEntryContentDedup);
        }
    }

    /**
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     * @param {boolean} enableTermEntryContentDedup
     * @param {Uint8Array|null} [glossaryJsonBytes]
     */
    _prepareTermEntrySerialization(entry, enableTermEntryContentDedup, glossaryJsonBytes = null) {
        if (
            enableTermEntryContentDedup &&
            hasPrecomputedTermEntryContent(entry)
        ) {
            return;
        }
        if (
            hasPrecomputedTermEntryContent(entry) &&
            typeof entry.glossaryJson === 'string'
        ) {
            return;
        }
        const glossaryJson = (typeof entry.glossaryJson === 'string') ? entry.glossaryJson : JSON.stringify(entry.glossary);
        if (!enableTermEntryContentDedup) {
            entry.glossaryJson = glossaryJson;
        }
        const definitionTags = entry.definitionTags ?? entry.tags ?? '';
        const termTags = entry.termTags ?? '';
        let hash1;
        let hash2;
        if (
            glossaryJsonBytes instanceof Uint8Array &&
            glossaryJsonBytes.byteLength > 0
        ) {
            const contentBytes = encodeRawTermContentBinary(entry.rules, definitionTags, termTags, glossaryJsonBytes, this._textEncoder);
            [hash1, hash2] = this._hashEntryContentBytesPair(contentBytes);
            entry.termEntryContentBytes = contentBytes;
            entry.termEntryContentDictName = RAW_TERM_CONTENT_DICT_NAME;
            entry.termEntryContentRawGlossaryJsonBytes = void 0;
        } else {
            const contentBytes = this._textEncoder.encode(this._createTermEntryContentJson(entry.rules, definitionTags, termTags, glossaryJson));
            [hash1, hash2] = this._hashEntryContentBytesPair(contentBytes);
            entry.termEntryContentBytes = contentBytes;
            entry.termEntryContentRawGlossaryJsonBytes = void 0;
        }
        entry.termEntryContentHash1 = hash1;
        entry.termEntryContentHash2 = hash2;
        entry.termEntryContentHash = hashPairToHex(hash1, hash2);
    }

    /**
     * @param {string} rules
     * @param {string} definitionTags
     * @param {string} termTags
     * @param {string} glossaryJson
     * @returns {string}
     */
    _createTermEntryContentJson(rules, definitionTags, termTags, glossaryJson) {
        return `{"rules":${this._quoteJsonStringCached(rules)},"definitionTags":${this._quoteJsonStringCached(definitionTags)},"termTags":${this._quoteJsonStringCached(termTags)},"glossary":${glossaryJson}}`;
    }

    /**
     * @param {string} value
     * @returns {string}
     */
    _quoteJsonStringCached(value) {
        const cached = this._jsonQuotedStringCache.get(value);
        if (typeof cached !== 'undefined') {
            // Promote to keep eviction order LRU-like.
            this._jsonQuotedStringCache.delete(value);
            this._jsonQuotedStringCache.set(value, cached);
            return cached;
        }
        const quoted = JSON.stringify(value);
        if (this._jsonQuotedStringCache.size >= JSON_QUOTED_STRING_CACHE_MAX_ENTRIES) {
            const oldestKey = this._jsonQuotedStringCache.keys().next().value;
            if (typeof oldestKey === 'string') {
                this._jsonQuotedStringCache.delete(oldestKey);
            }
        }
        this._jsonQuotedStringCache.set(value, quoted);
        return quoted;
    }

    /**
     * @param {Uint8Array} bytes
     * @returns {[number, number]}
     */
    _hashEntryContentBytesPair(bytes) {
        return hashTermEntryContentBytesPair(bytes);
    }

    /**
     * @param {import('dictionary-data').TermMeta} entry
     * @param {string} dictionary
     * @returns {import('dictionary-database').DatabaseTermMeta}
     * @throws {Error} If the row does not match a supported term metadata shape.
     */
    _convertTermMetaBankEntry(entry, dictionary) {
        if (!isExactBankRow(entry, 3)) {
            throw new Error('Invalid term metadata bank row');
        }
        const [expression, mode, data] = entry;
        if (typeof expression !== 'string') {
            throw new Error('Invalid term metadata expression');
        }
        if (
            !(
                (mode === 'freq' && isTermFrequencyData(data)) ||
                (mode === 'pitch' && isPitchData(data)) ||
                (mode === 'ipa' && isIpaData(data))
            )
        ) {
            throw new Error('Invalid term metadata mode or data');
        }
        return /** @type {import('dictionary-database').DatabaseTermMeta} */ ({expression, mode, data, dictionary});
    }

    /**
     * Version 1 kanji rows intentionally preserve the converter's legacy contract:
     * every trailing string after the first four fields is a meaning, even though
     * the current bundled v1 schema declares a four-item maximum.
     * @param {import('dictionary-data').KanjiV1} entry
     * @param {string} dictionary
     * @returns {import('dictionary-database').DatabaseKanjiEntry}
     * @throws {Error} If the row does not match the legacy version 1 kanji bank contract.
     */
    _convertKanjiBankEntryV1(entry, dictionary) {
        if (
            !Array.isArray(entry) ||
            entry.length < 4 ||
            !entry.every((value) => typeof value === 'string') ||
            entry[0].length === 0
        ) {
            throw new Error('Invalid version 1 kanji bank row');
        }
        const [character, onyomi, kunyomi, tags, ...meanings] = entry;
        return {character, onyomi, kunyomi, tags, meanings, dictionary};
    }

    /**
     * @param {import('dictionary-data').KanjiV3} entry
     * @param {string} dictionary
     * @returns {import('dictionary-database').DatabaseKanjiEntry}
     * @throws {Error} If the row does not match the version 3 kanji bank schema.
     */
    _convertKanjiBankEntryV3(entry, dictionary) {
        if (!isExactBankRow(entry, 6)) {
            throw new Error('Invalid version 3 kanji bank row');
        }
        const [character, onyomi, kunyomi, tags, meanings, stats] = entry;
        if (
            typeof character !== 'string' ||
            character.length === 0 ||
            typeof onyomi !== 'string' ||
            typeof kunyomi !== 'string' ||
            typeof tags !== 'string' ||
            !isStringArray(meanings) ||
            !isKanjiStats(stats)
        ) {
            throw new Error('Invalid version 3 kanji bank fields');
        }
        return {character, onyomi, kunyomi, tags, meanings, stats, dictionary};
    }

    /**
     * @param {import('dictionary-data').KanjiMeta} entry
     * @param {string} dictionary
     * @returns {import('dictionary-database').DatabaseKanjiMeta}
     * @throws {Error} If the row does not match the kanji metadata schema.
     */
    _convertKanjiMetaBankEntry(entry, dictionary) {
        if (!isExactBankRow(entry, 3)) {
            throw new Error('Invalid kanji metadata bank row');
        }
        const [character, mode, data] = entry;
        if (
            typeof character !== 'string' ||
            character.length === 0 ||
            mode !== 'freq' ||
            !isFrequencyData(data)
        ) {
            throw new Error('Invalid kanji metadata fields');
        }
        return {character, mode, data, dictionary};
    }

    /**
     * @param {import('dictionary-data').Tag} entry
     * @param {string} dictionary
     * @returns {import('dictionary-database').Tag}
     * @throws {Error} If the row does not match the tag bank schema.
     */
    _convertTagBankEntry(entry, dictionary) {
        if (!isExactBankRow(entry, 5)) {
            throw new Error('Invalid tag bank row');
        }
        const [name, category, order, notes, score] = entry;
        if (
            typeof name !== 'string' ||
            typeof category !== 'string' ||
            !isFiniteJsonNumber(order) ||
            typeof notes !== 'string' ||
            !isFiniteJsonNumber(score)
        ) {
            throw new Error('Invalid tag bank fields');
        }
        return {name, category, order, notes, score, dictionary};
    }

    /**
     * @param {import('dictionary-data').Index} index
     * @param {import('dictionary-database').Tag[]} results
     * @param {string} dictionary
     */
    _addOldIndexTags(index, results, dictionary) {
        const {tagMeta} = index;
        if (typeof tagMeta !== 'object' || tagMeta === null) { return; }
        for (const [name, value] of Object.entries(tagMeta)) {
            const {category, order, notes, score} = value;
            results.push({name, category, order, notes, score, dictionary});
        }
    }

    /**
     * Artifact term banks replace ordinary JSON term banks only when they
     * describe the same complete bank set. A stale or partially generated
     * artifact set must not silently hide ordinary source banks.
     * @param {ImportFileEntry[]} termFiles
     * @param {Iterable<string>} artifactFileNames
     * @returns {boolean}
     */
    _hasCompleteTermArtifactCoverage(termFiles, artifactFileNames) {
        const artifactNames = new Set(artifactFileNames);
        if (artifactNames.size === 0) { return false; }
        if (termFiles.length === 0) { return true; }
        if (artifactNames.size !== termFiles.length) { return false; }
        for (const {filename} of termFiles) {
            const match = /^term_bank_(\d+)\.json$/.exec(filename);
            if (match === null || !artifactNames.has(`term_bank_${match[1]}.mbtb`)) {
                return false;
            }
        }
        return true;
    }

    /**
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @param {import('dictionary-importer').QueryDetails} [queryDetails]
     * @returns {import('dictionary-importer').QueryResult}
     */
    _getArchiveFiles(fileMap, queryDetails = ARCHIVE_BANK_QUERY_DETAILS) {
        /** @type {import('dictionary-importer').QueryResult} */
        const results = new Map();

        for (const [fileType] of queryDetails) {
            results.set(fileType, []);
        }

        const standardBankQueries = queryDetails === ARCHIVE_BANK_QUERY_DETAILS;
        const candidateFileNames = standardBankQueries && fileMap instanceof DenseZipFileMap ?
            fileMap.getKeysMatchingFirstBytes(0x74, 0x6b) :
            fileMap.keys();
        for (const fileName of candidateFileNames) {
            // Every built-in bank pattern starts with "t" or "k". Most media
            // names cannot match; keep custom patterns on their original path.
            if (standardBankQueries) {
                const firstCharacter = fileName.charCodeAt(0);
                if (firstCharacter !== 0x74 && firstCharacter !== 0x6b) { continue; }
            }
            for (const [fileType, fileNameFormat] of queryDetails) {
                if (!fileNameFormat.test(fileName)) { continue; }
                const entries = results.get(fileType);

                if (typeof entries !== 'undefined') {
                    const fileEntry = fileMap.get(fileName);
                    if (typeof fileEntry !== 'undefined') { entries.push(fileEntry); }
                    break;
                }
            }
        }
        for (const [fileType, fileNameFormat] of queryDetails) {
            const entries = results.get(fileType);
            if (typeof entries === 'undefined') { continue; }
            entries.sort((a, b) => {
                const aFileName = typeof a.filename === 'string' ? a.filename : '';
                const bFileName = typeof b.filename === 'string' ? b.filename : '';
                const aMatch = fileNameFormat.exec(aFileName);
                const bMatch = fileNameFormat.exec(bFileName);
                if (aMatch === null) { return bMatch === null ? 0 : 1; }
                if (bMatch === null) { return -1; }
                return compareDecimalIntegerStrings(aMatch[1], bMatch[1]);
            });
        }
        return results;
    }

    /**
     * An artifact-only auxiliary-file shortcut is valid only when the manifest
     * describes term artifacts which are actually present in this archive.
     * Otherwise a stale or partial manifest must not suppress ordinary banks.
     * @param {{termBanksByArtifact: Map<string, {packedOffset: number, packedLength: number, rows: number|null}>, packedFileName: string|null}} manifest
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @returns {boolean}
     */
    _hasUsableArtifactTermSource(manifest, fileMap) {
        if (manifest.termBanksByArtifact.size === 0) { return false; }
        /** @type {ImportFileEntry[]} */
        const termFiles = [];
        for (const filename of fileMap.keys()) {
            if (/^term_bank_(\d+)\.json$/.test(filename)) {
                const fileEntry = fileMap.get(filename);
                if (typeof fileEntry !== 'undefined') { termFiles.push(fileEntry); }
            }
        }

        const packedFileName = manifest.packedFileName ?? TERM_BANK_PACKED_ARTIFACT_FILE;
        if (
            fileMap.has(packedFileName) &&
            this._hasCompleteTermArtifactCoverage(termFiles, manifest.termBanksByArtifact.keys())
        ) {
            return true;
        }

        const availableArtifactNames = [];
        for (const artifact of manifest.termBanksByArtifact.keys()) {
            if (fileMap.has(artifact)) { availableArtifactNames.push(artifact); }
        }
        return this._hasCompleteTermArtifactCoverage(termFiles, availableArtifactNames);
    }

    /**
     * @param {import('dictionary-importer').ArchiveFileMap} fileMap
     * @returns {Promise<{termBanksByArtifact: Map<string, {packedOffset: number, packedLength: number, rows: number|null}>, termBanksComplete: boolean, packedFileName: string|null, packedMediaFileName: string|null, packedMediaEntries: Array<{path: string, packedOffset: number, packedLength: number, mediaType: string, compressionMethod: number, uncompressedLength: number}>, packedMediaEntriesComplete: boolean, sharedGlossaryFileName: string|null, sharedGlossaryPackedOffset: number|null, sharedGlossaryPackedLength: number|null, sharedGlossaryCompression: string|null, sharedGlossaryUncompressedLength: number|null, termContentMode: string|null, prunedAuxFiles: boolean, includesMediaFiles: boolean}|null>}
     */
    async _readTermArtifactManifest(fileMap) {
        const manifestEntry = fileMap.get(TERM_BANK_ARTIFACT_MANIFEST_FILE);
        if (typeof manifestEntry === 'undefined') {
            return null;
        }
        let manifest;
        try {
            manifest = /** @type {{termBanks?: Array<{artifact?: unknown, packedOffset?: unknown, packedLength?: unknown, rows?: unknown}>, packedTermArtifact?: {file?: unknown}|null, mediaArtifact?: {file?: unknown, entries?: Array<{path?: unknown, packedOffset?: unknown, packedLength?: unknown, mediaType?: unknown, compressionMethod?: unknown, uncompressedLength?: unknown}>|null}|null, sharedGlossaryArtifact?: {file?: unknown, packedOffset?: unknown, packedLength?: unknown, compression?: unknown, uncompressedBytes?: unknown}|null, termContentMode?: unknown, prunedAuxFiles?: unknown, includesMediaFiles?: unknown}|null} */ (
                parseJson(await this._getData(/** @type {import('@zip.js/zip.js').Entry} */ (manifestEntry), new TextWriter()))
            );
        } catch (_) {
            return null;
        }
        if (!(typeof manifest === 'object' && manifest !== null) || Array.isArray(manifest)) {
            return null;
        }
        /** @type {Map<string, {packedOffset: number, packedLength: number, rows: number|null}>} */
        const termBanksByArtifact = new Map();
        let termBanksComplete = typeof manifest.termBanks === 'undefined' || Array.isArray(manifest.termBanks);
        const termBanks = Array.isArray(manifest.termBanks) ? manifest.termBanks : [];
        for (const termBank of termBanks) {
            if (!(typeof termBank === 'object' && termBank !== null)) {
                termBanksComplete = false;
                continue;
            }
            const artifact = typeof termBank.artifact === 'string' ? termBank.artifact : null;
            const packedOffset = Number.isSafeInteger(termBank.packedOffset) ? /** @type {number} */ (termBank.packedOffset) : -1;
            const packedLength = Number.isSafeInteger(termBank.packedLength) ? /** @type {number} */ (termBank.packedLength) : -1;
            const rows = this._getArtifactTermBankRowCount(termBank.rows);
            if (artifact === null || artifact.length === 0 || packedOffset < 0 || packedLength <= 0) {
                termBanksComplete = false;
                continue;
            }
            if (termBanksByArtifact.has(artifact)) {
                throw new Error(`Duplicate packed term artifact descriptor: ${JSON.stringify(artifact)}`);
            }
            termBanksByArtifact.set(artifact, {packedOffset, packedLength, rows});
        }
        const packedFileName = (
            typeof manifest.packedTermArtifact === 'object' &&
            manifest.packedTermArtifact !== null &&
            typeof manifest.packedTermArtifact.file === 'string'
        ) ?
            manifest.packedTermArtifact.file :
            null;
        const packedMediaFileName = (
            typeof manifest.mediaArtifact === 'object' &&
            manifest.mediaArtifact !== null &&
            typeof manifest.mediaArtifact.file === 'string'
        ) ?
            manifest.mediaArtifact.file :
            null;
        /** @type {Array<{path: string, packedOffset: number, packedLength: number, mediaType: string, compressionMethod: number, uncompressedLength: number}>} */
        const packedMediaEntries = [];
        const mediaArtifact = (
            typeof manifest.mediaArtifact === 'object' &&
            manifest.mediaArtifact !== null
        ) ?
            manifest.mediaArtifact :
            null;
        let packedMediaEntriesComplete = mediaArtifact === null || typeof mediaArtifact.entries === 'undefined' || Array.isArray(mediaArtifact.entries);
        const mediaEntries = mediaArtifact !== null && Array.isArray(mediaArtifact.entries) ?
            mediaArtifact.entries :
            [];
        for (const mediaEntry of mediaEntries) {
            if (!(typeof mediaEntry === 'object' && mediaEntry !== null)) {
                packedMediaEntriesComplete = false;
                continue;
            }
            const path = typeof mediaEntry.path === 'string' ? mediaEntry.path : null;
            const packedOffset = Number.isSafeInteger(mediaEntry.packedOffset) ? /** @type {number} */ (mediaEntry.packedOffset) : -1;
            const packedLength = Number.isSafeInteger(mediaEntry.packedLength) ? /** @type {number} */ (mediaEntry.packedLength) : -1;
            const mediaType = typeof mediaEntry.mediaType === 'string' ? mediaEntry.mediaType : null;
            const compressionMethod = typeof mediaEntry.compressionMethod === 'undefined' ? ZIP_COMPRESSION_METHOD_STORE : mediaEntry.compressionMethod;
            const uncompressedLength = typeof mediaEntry.uncompressedLength === 'undefined' ? packedLength : mediaEntry.uncompressedLength;
            if (
                path === null || mediaType === null || packedOffset < 0 || packedLength <= 0 ||
                typeof compressionMethod !== 'number' || !Number.isInteger(compressionMethod) ||
                typeof uncompressedLength !== 'number' || !Number.isSafeInteger(uncompressedLength) || uncompressedLength <= 0
            ) {
                packedMediaEntriesComplete = false;
                continue;
            }
            packedMediaEntries.push({path, packedOffset, packedLength, mediaType, compressionMethod, uncompressedLength});
        }
        const sharedGlossaryFileName = (
            typeof manifest.sharedGlossaryArtifact === 'object' &&
            manifest.sharedGlossaryArtifact !== null &&
            typeof manifest.sharedGlossaryArtifact.file === 'string'
        ) ?
            manifest.sharedGlossaryArtifact.file :
            null;
        const sharedGlossaryPackedOffset = (
            typeof manifest.sharedGlossaryArtifact === 'object' &&
            manifest.sharedGlossaryArtifact !== null &&
            Number.isSafeInteger(manifest.sharedGlossaryArtifact.packedOffset)
        ) ?
            /** @type {number} */ (manifest.sharedGlossaryArtifact.packedOffset) :
            null;
        const sharedGlossaryPackedLength = (
            typeof manifest.sharedGlossaryArtifact === 'object' &&
            manifest.sharedGlossaryArtifact !== null &&
            Number.isSafeInteger(manifest.sharedGlossaryArtifact.packedLength)
        ) ?
            /** @type {number} */ (manifest.sharedGlossaryArtifact.packedLength) :
            null;
        const sharedGlossaryCompression = (
            typeof manifest.sharedGlossaryArtifact === 'object' &&
            manifest.sharedGlossaryArtifact !== null &&
            typeof manifest.sharedGlossaryArtifact.compression === 'string'
        ) ?
            manifest.sharedGlossaryArtifact.compression :
            null;
        const sharedGlossaryUncompressedLength = (
            typeof manifest.sharedGlossaryArtifact === 'object' &&
            manifest.sharedGlossaryArtifact !== null &&
            Number.isSafeInteger(manifest.sharedGlossaryArtifact.uncompressedBytes)
        ) ?
            /** @type {number} */ (manifest.sharedGlossaryArtifact.uncompressedBytes) :
            null;
        const termContentModeValue = manifest.termContentMode;
        const termContentMode = typeof termContentModeValue === 'string' ? termContentModeValue : null;
        const prunedAuxFiles = manifest.prunedAuxFiles === true;
        const includesMediaFiles = manifest.includesMediaFiles === true;
        return {
            termBanksByArtifact,
            termBanksComplete,
            packedFileName,
            packedMediaFileName,
            packedMediaEntries,
            packedMediaEntriesComplete,
            sharedGlossaryFileName,
            sharedGlossaryPackedOffset,
            sharedGlossaryPackedLength,
            sharedGlossaryCompression,
            sharedGlossaryUncompressedLength,
            termContentMode,
            prunedAuxFiles,
            includesMediaFiles,
        };
    }

    /**
     * @param {{sharedGlossaryFileName?: string|null, sharedGlossaryPackedOffset?: number|null, sharedGlossaryPackedLength?: number|null, sharedGlossaryCompression?: string|null, sharedGlossaryUncompressedLength?: number|null, termContentMode?: string|null}} manifest
     * @throws {Error} If the shared-glossary descriptor is incomplete or unsupported.
     */
    _validateSharedGlossaryArtifactDescriptor(manifest) {
        const {
            sharedGlossaryFileName = null,
            sharedGlossaryPackedOffset = null,
            sharedGlossaryPackedLength = null,
            sharedGlossaryCompression = null,
            sharedGlossaryUncompressedLength = null,
            termContentMode = null,
        } = manifest;
        const hasDescriptor = (
            sharedGlossaryFileName !== null ||
            sharedGlossaryPackedOffset !== null ||
            sharedGlossaryPackedLength !== null ||
            sharedGlossaryCompression !== null ||
            sharedGlossaryUncompressedLength !== null
        );
        if (!hasDescriptor) { return; }

        if (sharedGlossaryCompression !== null && sharedGlossaryCompression !== 'zstd') {
            throw new Error(`Unsupported shared glossary compression: ${JSON.stringify(sharedGlossaryCompression)}`);
        }
        if (
            sharedGlossaryUncompressedLength !== null &&
            (!Number.isSafeInteger(sharedGlossaryUncompressedLength) || sharedGlossaryUncompressedLength <= 0)
        ) {
            throw new Error('Shared glossary uncompressed length is invalid');
        }
        if (
            (
                sharedGlossaryCompression === 'zstd' ||
                termContentMode === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME
            ) &&
            sharedGlossaryUncompressedLength === null
        ) {
            throw new Error('Compressed shared glossary is missing its uncompressed length');
        }
    }

    /**
     * Requires a materialized shared glossary only when artifact term banks
     * are actually selected. Ordinary JSON fallback must remain independent
     * of stale artifact metadata.
     * @param {{termContentMode: string|null, sharedGlossaryPackedOffset: number|null, sharedGlossaryPackedLength: number|null}} manifest
     * @param {boolean} useTermArtifactFiles
     * @param {boolean} usePackedTermArtifactSource
     * @param {boolean} hasStandaloneArtifact
     * @throws {Error} If selected shared-glossary term artifacts have no usable glossary source.
     */
    _validateSelectedSharedGlossaryArtifactSource(
        manifest,
        useTermArtifactFiles,
        usePackedTermArtifactSource,
        hasStandaloneArtifact,
    ) {
        if (!useTermArtifactFiles && !usePackedTermArtifactSource) { return; }
        if (
            manifest.termContentMode !== RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME &&
            manifest.termContentMode !== RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME
        ) {
            return;
        }
        const hasPackedArtifact = (
            usePackedTermArtifactSource &&
            Number.isSafeInteger(manifest.sharedGlossaryPackedOffset) &&
            /** @type {number} */ (manifest.sharedGlossaryPackedOffset) >= 0 &&
            Number.isSafeInteger(manifest.sharedGlossaryPackedLength) &&
            /** @type {number} */ (manifest.sharedGlossaryPackedLength) > 0
        );
        if (!hasStandaloneArtifact && !hasPackedArtifact) {
            throw new Error('Selected shared-glossary term artifacts are missing their glossary artifact');
        }
    }

    /**
     * @param {{termBanksByArtifact: Map<string, {packedOffset: number, packedLength: number, rows: number|null}>, sharedGlossaryPackedOffset: number|null, sharedGlossaryPackedLength: number|null}} manifest
     * @param {number} artifactLength
     * @throws {Error} If a packed term or shared-glossary span is invalid.
     */
    _validatePackedTermArtifactManifest(manifest, artifactLength) {
        for (const [artifact, {packedOffset, packedLength, rows}] of manifest.termBanksByArtifact) {
            if (!this._isValidPackedArtifactSpan(packedOffset, packedLength, artifactLength)) {
                throw new Error(`Packed term artifact span is out of bounds for '${artifact}'`);
            }
            if (rows !== null && (!Number.isSafeInteger(rows) || rows < 0)) {
                throw new Error(`Packed term artifact row count is invalid for '${artifact}'`);
            }
        }
        const {sharedGlossaryPackedOffset, sharedGlossaryPackedLength} = manifest;
        if ((sharedGlossaryPackedOffset === null) !== (sharedGlossaryPackedLength === null)) {
            throw new Error('Packed shared glossary artifact span is incomplete');
        }
        if (
            sharedGlossaryPackedOffset !== null &&
            sharedGlossaryPackedLength !== null &&
            !this._isValidPackedArtifactSpan(
                sharedGlossaryPackedOffset,
                sharedGlossaryPackedLength,
                artifactLength,
            )
        ) {
            throw new Error('Packed shared glossary artifact span is out of bounds');
        }
    }

    /**
     * @param {Array<{path: string, packedOffset: number, packedLength: number, compressionMethod: number, uncompressedLength: number}>} entries
     * @param {number} artifactLength
     * @param {boolean} preserveCompressedMedia
     * @throws {Error} If a packed media span or preserved compression descriptor is invalid.
     */
    _validatePackedMediaArtifactManifest(entries, artifactLength, preserveCompressedMedia) {
        const paths = new Set();
        for (const {path, packedOffset, packedLength, compressionMethod, uncompressedLength} of entries) {
            if (paths.has(path)) {
                throw new Error(`Duplicate packed media artifact path: ${JSON.stringify(path)}`);
            }
            paths.add(path);
            if (!this._isValidPackedArtifactSpan(packedOffset, packedLength, artifactLength)) {
                throw new Error(`Packed media artifact span is out of bounds for ${JSON.stringify(path)}`);
            }
            if (!preserveCompressedMedia) { continue; }
            if (compressionMethod !== ZIP_COMPRESSION_METHOD_STORE && compressionMethod !== ZIP_COMPRESSION_METHOD_DEFLATE) {
                throw new Error(`Unsupported packed media compression method ${compressionMethod} for ${JSON.stringify(path)}`);
            }
            if (!Number.isSafeInteger(uncompressedLength) || uncompressedLength <= 0) {
                throw new Error(`Packed media uncompressed length is invalid for ${JSON.stringify(path)}`);
            }
            if (compressionMethod === ZIP_COMPRESSION_METHOD_STORE && uncompressedLength !== packedLength) {
                throw new Error(`Stored packed media length mismatch for ${JSON.stringify(path)}`);
            }
        }
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @param {number} totalLength
     * @returns {boolean}
     */
    _isValidPackedArtifactSpan(offset, length, totalLength) {
        return (
            Number.isSafeInteger(offset) &&
            offset >= 0 &&
            Number.isSafeInteger(length) &&
            length > 0 &&
            Number.isSafeInteger(totalLength) &&
            totalLength >= 0 &&
            offset <= totalLength - length
        );
    }

    /**
     * @param {ImportFileEntry[]} termArtifactFiles
     * @returns {Promise<Map<string, Uint8Array>>}
     */
    async _preloadTermArtifactFiles(termArtifactFiles) {
        /** @type {Map<string, Uint8Array>} */
        const results = new Map();
        for (let i = 0; i < termArtifactFiles.length; i += TERM_ARTIFACT_PRELOAD_CONCURRENCY) {
            const batch = termArtifactFiles.slice(i, i + TERM_ARTIFACT_PRELOAD_CONCURRENCY);
            const batchResults = await joinPromises(batch.map(async (termFile) => {
                const bytes = await this._getData(termFile, new Uint8ArrayWriter());
                return [termFile.filename, bytes];
            }));
            for (const [filename, bytes] of batchResults) {
                results.set(/** @type {string} */ (filename), /** @type {Uint8Array} */ (bytes));
            }
        }
        return results;
    }

    /**
     * @param {unknown} value
     * @returns {number|null}
     */
    _getArtifactTermBankRowCount(value) {
        return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ?
            /** @type {number} */ (value) :
            null;
    }

    /**
     * @param {number|null} totalRows
     * @returns {number|null}
     */
    _getExpectedTermRecordImportBytes(totalRows) {
        const bytesPerRowEstimate = 128;
        return (
            Number.isSafeInteger(totalRows) &&
            /** @type {number} */ (totalRows) > 0 &&
            /** @type {number} */ (totalRows) <= Math.floor(Number.MAX_SAFE_INTEGER / bytesPerRowEstimate)
        ) ?
            /** @type {number} */ (totalRows) * bytesPerRowEstimate :
            null;
    }

    /**
     * This is an eligibility hint from the selected raw term banks, not an
     * output-size estimate. Check every entry even after the worker threshold
     * is reached so missing or malformed metadata always declines the hint.
     * @param {ImportFileEntry[]} termFiles
     * @returns {number|null}
     */
    _getRawTermBankSourceBytes(termFiles) {
        let total = 0;
        try {
            for (const file of termFiles) {
                const size = /** @type {unknown} */ (Reflect.get(file, 'uncompressedSize'));
                if (
                    typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 ||
                    size > Number.MAX_SAFE_INTEGER - total
                ) {
                    return null;
                }
                total += size;
            }
        } catch (_) {
            // A performance hint must not add a failure to the import path.
            return null;
        }
        return total;
    }

    /**
     * @param {Uint8Array|null} packedTermArtifactBytes
     * @param {Uint8Array|null} sharedGlossaryArtifactBytes
     * @param {{termBanksByArtifact: Map<string, {packedOffset: number, packedLength: number, rows: number|null}>}|null} termArtifactManifest
     * @param {Map<string, Uint8Array>|null} preloadedTermArtifactBytes
     * @param {ImportFileEntry[]} termArtifactFiles
     * @returns {number|null}
     */
    _estimateExpectedTermContentImportBytes(
        packedTermArtifactBytes,
        sharedGlossaryArtifactBytes,
        termArtifactManifest,
        preloadedTermArtifactBytes,
        termArtifactFiles,
    ) {
        let total = 0;
        /**
         * @param {number} value
         * @returns {boolean}
         */
        const addBytes = (value) => {
            if (
                !Number.isSafeInteger(value) ||
                value < 0 ||
                value > Number.MAX_SAFE_INTEGER - total
            ) {
                return false;
            }
            total += value;
            return true;
        };
        if (packedTermArtifactBytes instanceof Uint8Array) {
            if (!addBytes(packedTermArtifactBytes.byteLength)) { return null; }
        } else if (preloadedTermArtifactBytes !== null) {
            for (const bytes of preloadedTermArtifactBytes.values()) {
                if (!addBytes(bytes.byteLength)) { return null; }
            }
        } else if (termArtifactManifest !== null) {
            for (const {packedLength} of termArtifactManifest.termBanksByArtifact.values()) {
                if (!addBytes(packedLength)) { return null; }
            }
        } else {
            for (const termArtifactFile of termArtifactFiles) {
                const artifactUncompressedSize = /** @type {unknown} */ (Reflect.get(termArtifactFile, 'uncompressedSize'));
                const artifactBytes = /** @type {unknown} */ (Reflect.get(termArtifactFile, 'bytes'));
                let size = 0;
                if (typeof artifactUncompressedSize === 'number') {
                    if (!Number.isSafeInteger(artifactUncompressedSize) || artifactUncompressedSize < 0) {
                        return null;
                    }
                    size = artifactUncompressedSize;
                } else if (artifactBytes instanceof Uint8Array) {
                    size = artifactBytes.byteLength;
                }
                if (!addBytes(size)) { return null; }
            }
        }
        if (
            sharedGlossaryArtifactBytes instanceof Uint8Array &&
            !(packedTermArtifactBytes instanceof Uint8Array) &&
            !addBytes(sharedGlossaryArtifactBytes.byteLength)
        ) {
            return null;
        }
        return total > 0 ? total : null;
    }

    /**
     * @param {Map<string, {packedOffset: number, packedLength: number, rows: number|null}>} termBanksByArtifact
     * @returns {{filename: string}[]}
     */
    _createPackedTermArtifactFiles(termBanksByArtifact) {
        return [...termBanksByArtifact.keys()]
            .sort((a, b) => {
                const aMatch = /term_bank_(\d+)\.mbtb$/i.exec(a);
                const bMatch = /term_bank_(\d+)\.mbtb$/i.exec(b);
                if (aMatch === null) { return bMatch === null ? 0 : 1; }
                if (bMatch === null) { return -1; }
                return compareDecimalIntegerStrings(aMatch[1], bMatch[1]);
            })
            .map((filename) => ({filename}));
    }

    /**
     * @template [TEntry=unknown]
     * @template [TResult=unknown]
     * @param {ImportFileEntry[]} files
     * @param {(entry: TEntry, dictionaryTitle: string) => TResult} convertEntry
     * @param {string} dictionaryTitle
     * @returns {Promise<TResult[]>}
     */
    async _readFileSequence(files, convertEntry, dictionaryTitle) {
        const results = [];
        for (const file of files) {
            const content = await this._getData(file, new TextWriter());
            let entries;

            try {
                /** @type {unknown} */
                entries = parseJson(content);
            } catch (error) {
                if (error instanceof Error) {
                    throw new Error(error.message + ` in '${file.filename}'`);
                }
            }

            if (!Array.isArray(entries)) {
                throw new Error(`Expected a JSON array in '${file.filename}'`);
            }
            for (const entry of /** @type {TEntry[]} */ (entries)) {
                try {
                    results.push(convertEntry(entry, dictionaryTitle));
                } catch (error) {
                    const entryError = toError(error);
                    throw new Error(`${entryError.message} in '${file.filename}'`, {cause: entryError});
                }
            }
        }
        return results;
    }

    /**
     * @param {import('@zip.js/zip.js').Entry} termFile
     * @param {import('dictionary-data').IndexVersion} version
     * @param {string} dictionaryTitle
     * @param {boolean} prefixWildcardsSupported
     * @param {boolean} useMediaPipeline
     * @param {boolean} enableTermEntryContentDedup
     * @param {'baseline'|'raw-bytes'} termContentStorageMode
     * @returns {Promise<{termList: import('dictionary-database').DatabaseTermEntry[], requirements: import('dictionary-importer').ImportRequirement[]|null}>}
     */
    async _readTermBankFile(
        termFile,
        version,
        dictionaryTitle,
        prefixWildcardsSupported,
        useMediaPipeline,
        enableTermEntryContentDedup,
        termContentStorageMode,
    ) {
        // The native layout is format 3: legacy format 1 appends each glossary
        // string as its own row field, rather than storing a glossary array.
        if (version === 3 && !this._disableTermBankWasmFastPath) {
            try {
                return await this._readTermBankFileFast(
                    termFile,
                    version,
                    dictionaryTitle,
                    prefixWildcardsSupported,
                    useMediaPipeline,
                    enableTermEntryContentDedup,
                    termContentStorageMode,
                );
            } catch (e) {
                if (e instanceof TermBankWasmResourceError || e instanceof DictionarySourceIntegrityError) { throw e; }
                this._logImport(`term file ${termFile.filename}: wasm parse fallback (${/** @type {Error} */ (toError(e)).message})`);
            }
        } else if (this._disableTermBankWasmFastPath) {
            this._logImport(`term file ${termFile.filename}: wasm parser disabled by import flag`);
        }
        const content = await this._getData(termFile, new TextWriter());
        let entries = /** @type {unknown} */ ([]);
        try {
            entries = parseJson(content);
        } catch (error) {
            if (error instanceof Error) {
                throw new Error(error.message + ` in '${termFile.filename}'`);
            }
        }
        if (!Array.isArray(entries)) {
            throw new Error(`Expected a JSON array in '${termFile.filename}'`);
        }
        const parsedEntries = /** @type {unknown[]} */ (entries);
        /** @type {import('dictionary-importer').ImportRequirement[]|null} */
        const requirements = useMediaPipeline ? [] : null;

        /** @type {import('dictionary-database').DatabaseTermEntry[]} */
        const result = [];
        result.length = parsedEntries.length;

        for (let i = 0, ii = parsedEntries.length; i < ii; ++i) {
            const raw = parsedEntries[i];
            const entry = version === 1 ? this._convertTermBankEntryV1(/** @type {import('dictionary-data').TermV1} */ (raw), dictionaryTitle) : this._convertTermBankEntryV3(/** @type {import('dictionary-data').TermV3} */ (raw), dictionaryTitle);

            this._assignPrefixReverseFields(entry, prefixWildcardsSupported);

            if (requirements !== null) {
                const glossaryList = entry.glossary;
                for (let j = 0, jj = glossaryList.length; j < jj; ++j) {
                    const glossary = glossaryList[j];
                    if (typeof glossary !== 'object' || glossary === null || Array.isArray(glossary)) { continue; }
                    glossaryList[j] = this._formatDictionaryTermGlossaryObject(glossary, entry, requirements);
                }
            }

            if (requirements === null) {
                this._prepareTermEntrySerialization(entry, enableTermEntryContentDedup);
            }
            result[i] = entry;
        }
        return {termList: result, requirements};
    }

    /**
     * @param {import('@zip.js/zip.js').Entry} termFile
     * @param {import('dictionary-data').IndexVersion} version
     * @param {string} dictionaryTitle
     * @param {boolean} prefixWildcardsSupported
     * @param {boolean} useMediaPipeline
     * @param {boolean} enableTermEntryContentDedup
     * @param {'baseline'|'raw-bytes'} termContentStorageMode
     * @param {(termList: import('dictionary-database').DatabaseTermEntry[], requirements: import('dictionary-importer').ImportRequirement[]|null, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}, deferredProjectedMedia?: import('./term-bank-wasm-parser.js').ProjectedMediaReferences|null) => Promise<void>|void} [onChunk]
     * @param {Uint8Array|Uint8Array[]|Promise<Uint8Array|Uint8Array[]>|import('./term-bank-source-pipeline.js').DeferredTermBankSourceBatch|{loaders: Array<() => Promise<Uint8Array|{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string}>>, estimatedByteLengths: number[], compressed?: boolean}|null} [preloadedBytes]
     * @param {number|null} [wasmRowChunkSizeOverride]
     * @param {boolean} [allowNativeImageProjection]
     * @param {(() => boolean)|null} [shouldPrecompressTermContent]
     * @param {(() => Promise<void>|void)|null} [onPipelineStarted]
     * @param {boolean} [deferProjectedMedia]
     * @param {(() => void)|null} [onWorkersDraining]
     * @returns {Promise<{termList: import('dictionary-database').DatabaseTermEntry[], requirements: import('dictionary-importer').ImportRequirement[]|null}>}
     */
    async _readTermBankFileFast(termFile, version, dictionaryTitle, prefixWildcardsSupported, useMediaPipeline, enableTermEntryContentDedup, termContentStorageMode, onChunk = void 0, preloadedBytes = null, wasmRowChunkSizeOverride = null, allowNativeImageProjection = false, shouldPrecompressTermContent = null, onPipelineStarted = null, deferProjectedMedia = false, onWorkersDraining = null) {
        this._lastFastTermBankReadProfile = null;
        /** @type {import('./term-bank-source-pipeline.js').DeferredTermBankSourceBatch|null} */
        let deferredSourceBatch = null;
        /** @type {{loaders: Array<() => Promise<Uint8Array|{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string}>>, estimatedByteLengths: number[], compressed?: boolean, directBlobSource?: import('./term-bank-source-pipeline.js').DirectTermBankBlobSource}|null} */
        let lazySourceBatch = null;
        if (
            typeof preloadedBytes === 'object' &&
            preloadedBytes !== null &&
            !Array.isArray(preloadedBytes) &&
            'promises' in preloadedBytes &&
            'estimatedByteLengths' in preloadedBytes
        ) {
            deferredSourceBatch = preloadedBytes;
        } else if (
            typeof preloadedBytes === 'object' &&
            preloadedBytes !== null &&
            !Array.isArray(preloadedBytes) &&
            'loaders' in preloadedBytes &&
            'estimatedByteLengths' in preloadedBytes
        ) {
            lazySourceBatch = preloadedBytes;
        }
        /** @type {Uint8Array|Uint8Array[]|null} */
        let bytes = null;
        if (deferredSourceBatch === null && lazySourceBatch === null) {
            bytes = /** @type {Uint8Array|Uint8Array[]} */ (
                preloadedBytes !== null ? await preloadedBytes : await this._getData(termFile, new Uint8ArrayWriter())
            );
        }
        /** @type {Uint8Array[]|null} */
        let sourceByteArrays = bytes === null ? null : (Array.isArray(bytes) ? bytes : [bytes]);
        if (sourceByteArrays !== null && !sourceByteArrays.every((sourceBytes) => getJsonArrayContentSpan(sourceBytes) !== null)) {
            throw new Error(`Expected a JSON array in '${termFile.filename}'`);
        }
        const totalSourceBytes = sourceByteArrays !== null ?
            sourceByteArrays.reduce((sum, sourceBytes) => sum + sourceBytes.byteLength, 0) :
            (deferredSourceBatch?.estimatedByteLengths ?? lazySourceBatch?.estimatedByteLengths ?? []).reduce((sum, length) => sum + length, 0);
        let wasmRowChunkSize = this._termBankWasmRowChunkSize;
        if (this._adaptiveTermBankWasmRowChunkSizeTiered) {
            if (
                totalSourceBytes >= ADAPTIVE_TERM_BANK_WASM_ROW_CHUNK_SIZE_THRESHOLD_BYTES &&
                totalSourceBytes < ADAPTIVE_TERM_BANK_WASM_ROW_CHUNK_SIZE_UPPER_BOUND_BYTES
            ) {
                wasmRowChunkSize = Math.max(wasmRowChunkSize, 4096);
            }
        } else if (
            this._adaptiveTermBankWasmRowChunkSize &&
            totalSourceBytes >= ADAPTIVE_TERM_BANK_WASM_ROW_CHUNK_SIZE_THRESHOLD_BYTES
        ) {
            wasmRowChunkSize = Math.max(wasmRowChunkSize, 4096);
        }
        const wasmInitialContentBytesPerRow = this._termBankWasmInitialContentBytesPerRow;
        const streamToChunkHandler = typeof onChunk === 'function';
        if (streamToChunkHandler && !useMediaPipeline) {
            wasmRowChunkSize = Math.max(wasmRowChunkSize, NO_MEDIA_FAST_PATH_TERM_BANK_WASM_ROW_CHUNK_SIZE);
        }
        if (typeof wasmRowChunkSizeOverride === 'number' && Number.isFinite(wasmRowChunkSizeOverride) && wasmRowChunkSizeOverride > 0) {
            wasmRowChunkSize = Math.trunc(wasmRowChunkSizeOverride);
        }
        /** @type {import('dictionary-importer').ImportRequirement[]|null} */
        const requirements = (useMediaPipeline && !streamToChunkHandler) ? [] : null;
        /** @type {import('dictionary-database').DatabaseTermEntry[]} */
        const termList = [];
        const useRawBytesDirectContent = (termContentStorageMode === 'raw-bytes' && !useMediaPipeline);
        const useMediaDirectArtifactChunkImport = (
            termContentStorageMode === 'raw-bytes' &&
            streamToChunkHandler &&
            useMediaPipeline &&
            this._skipImageMetadata &&
            this._wasmPassThroughTermContent &&
            this._usePrecomputedContentForMediaRows
        );
        const useDirectArtifactChunkImport = streamToChunkHandler && (useRawBytesDirectContent || useMediaDirectArtifactChunkImport);
        const includeContentMetadata = useDirectArtifactChunkImport ? true : (useRawBytesDirectContent ? false : (this._wasmPassThroughTermContent || !this._wasmSkipUnusedTermContentEncoding));
        const minimalDecode = (
            this._wasmCanonicalRowsFastPath &&
            (!useMediaPipeline || useMediaDirectArtifactChunkImport) &&
            includeContentMetadata
        );
        const usePrecomputedContentForMediaRows = useMediaPipeline && this._wasmPassThroughTermContent && this._usePrecomputedContentForMediaRows;
        const useLazyGlossaryDecode = useRawBytesDirectContent || (useMediaPipeline && (this._lazyGlossaryDecodeForMedia || this._glossaryMediaFastScan || usePrecomputedContentForMediaRows));
        const useMediaHintFastScan = useMediaPipeline && (
            this._wasmPassThroughTermContent ||
            this._lazyGlossaryDecodeForMedia ||
            this._glossaryMediaFastScan ||
            usePrecomputedContentForMediaRows
        );
        try {
            let importerMaterializationMs = 0;
            let importerChunkSinkMs = 0;
            let importerChunkCount = 0;
            let importerTotalRows = 0;
            /**
             * @param {unknown} parsedRows
             * @param {{processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}} chunkProgress
             */
            const handleParsedChunk = async (parsedRows, chunkProgress) => {
                ++importerChunkCount;
                importerTotalRows = chunkProgress.processedRows;
                /** @type {import('dictionary-importer').ImportRequirement[]|null} */
                const requirementsForChunk = useMediaPipeline ? [] : null;
                if (requirementsForChunk !== null) {
                    requirementsForChunk.length = 0;
                }
                if (useDirectArtifactChunkImport) {
                    const tMaterializationStart = Date.now();
                    const columnChunk = /** @type {DirectTermChunk & {mediaRows: Array<{index: number, row: ParsedTermBankChunkRow, imagePaths?: string[]}>, projectedMedia?: import('./term-bank-wasm-parser.js').ProjectedMediaReferences}} */ (/** @type {unknown} */ (parsedRows));
                    const {mediaRows, projectedMedia, ...columnPayload} = columnChunk;
                    /** @type {import('./term-bank-wasm-parser.js').ProjectedMediaReferences|null} */
                    let deferredProjectedMedia = null;
                    if (requirementsForChunk !== null) {
                        if (deferProjectedMedia && mediaRows.length === 0 && typeof projectedMedia !== 'undefined') {
                            if (projectedMedia.paths.length > 0) {
                                deferredProjectedMedia = projectedMedia;
                            }
                        } else {
                            const diagnosticKeys = this._createMediaReferenceDiagnostics(columnChunk);
                            let diagnosticIndex = 0;
                            let projectedIndex = 0;
                            let projectedPathStart = 0;
                            const addProjectedReferencesBefore = (/** @type {number} */ nextIndex) => {
                                if (typeof projectedMedia === 'undefined') { return; }
                                const {rowIndexes, pathEnds, paths, diagnosticKeys: projectedDiagnosticKeys} = projectedMedia;
                                while (projectedIndex < rowIndexes.length && rowIndexes[projectedIndex] < nextIndex) {
                                    const entry = {dictionary: dictionaryTitle, diagnosticKeys: projectedDiagnosticKeys, diagnosticIndex: projectedIndex};
                                    const pathEnd = pathEnds[projectedIndex];
                                    for (let i = projectedPathStart; i < pathEnd; ++i) {
                                        this._addFastMediaRequirement(paths[i], entry, requirementsForChunk);
                                    }
                                    projectedPathStart = pathEnd;
                                    ++projectedIndex;
                                }
                            };
                            for (const {index, row, imagePaths} of mediaRows) {
                                addProjectedReferencesBefore(index);
                                if (typeof imagePaths !== 'undefined' && diagnosticKeys !== null) {
                                    const entry = {dictionary: dictionaryTitle, diagnosticKeys, diagnosticIndex: diagnosticIndex++};
                                    for (const path of imagePaths) { this._addFastMediaRequirement(path, entry, requirementsForChunk); }
                                    continue;
                                }
                                const expression = row.expression.length > 0 ? row.expression : decodeUtf8Bytes(UTF8_FIELD_TEXT_DECODER, row.expressionBytes ?? columnChunk.expressionBytesList[index]);
                                let reading = expression;
                                if (columnChunk.readingEqualsExpressionList[index] !== 1) {
                                    reading = row.reading.length > 0 ? row.reading : decodeUtf8Bytes(UTF8_FIELD_TEXT_DECODER, row.readingBytes ?? columnChunk.readingBytesList[index]);
                                }
                                /** @type {import('dictionary-database').DatabaseTermEntry} */
                                const entry = {
                                    expression,
                                    reading,
                                    definitionTags: row.definitionTags ?? '',
                                    rules: row.rules ?? '',
                                    score: row.score,
                                    glossary: [],
                                    termTags: row.termTags ?? '',
                                    dictionary: dictionaryTitle,
                                };
                                let glossaryList;
                                if (
                                    this._skipImageMetadata &&
                                    hasPrecomputedTermEntryContent(row) &&
                                    this._tryAddFastMediaRequirementsFromFastRow(row, entry, requirementsForChunk)
                                ) {
                                    continue;
                                } else if (usePrecomputedContentForMediaRows && hasPrecomputedTermEntryContent(row)) {
                                    const contentPayload = this._parseTermEntryContentFromFastRow(row, termFile.filename);
                                    entry.rules = contentPayload.rules;
                                    entry.definitionTags = contentPayload.definitionTags;
                                    entry.termTags = contentPayload.termTags;
                                    glossaryList = contentPayload.glossary;
                                } else {
                                    glossaryList = this._parseGlossaryJsonFromFastRow(this._getFastRowGlossaryJson(row), termFile.filename);
                                }
                                for (const glossary of glossaryList) {
                                    if (typeof glossary === 'object' && glossary !== null && !Array.isArray(glossary)) {
                                        this._formatDictionaryTermGlossaryObject(glossary, entry, requirementsForChunk);
                                    }
                                }
                            }
                            addProjectedReferencesBefore(Infinity);
                        }
                    }
                    importerMaterializationMs += Math.max(0, Date.now() - tMaterializationStart);
                    const tChunkSinkStart = Date.now();
                    await /** @type {(termList: DirectTermChunk, requirements: import('dictionary-importer').ImportRequirement[]|null, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}, deferredProjectedMedia?: import('./term-bank-wasm-parser.js').ProjectedMediaReferences|null) => Promise<void>|void} */ (/** @type {unknown} */ (onChunk))(
                        {
                            ...columnPayload,
                            dictionary: dictionaryTitle,
                            dictionaryTotalRows: chunkProgress.totalRows,
                            isCompleteCompressedSourceGroup: (
                                lazySourceBatch?.compressed === true &&
                                (requirementsForChunk === null || useMediaDirectArtifactChunkImport) &&
                                columnPayload.contentRowStart === 0 &&
                                columnPayload.contentDedupPlan?.sourceRowCount === columnPayload.rowCount
                            ),
                            contentDictNameList: null,
                            uniformContentDictName: RAW_TERM_CONTENT_TOKEN_DICT_NAME,
                        },
                        requirementsForChunk,
                        chunkProgress,
                        deferredProjectedMedia,
                    );
                    importerChunkSinkMs += Math.max(0, Date.now() - tChunkSinkStart);
                    return;
                }
                const decodedRows = /** @type {ParsedTermBankChunkRow[]} */ (/** @type {unknown} */ (parsedRows));
                /** @type {import('dictionary-database').DatabaseTermEntry[]} */
                const termListChunk = [];
                termListChunk.length = decodedRows.length;
                const tMaterializationStart = Date.now();
                for (let i = 0, ii = decodedRows.length; i < ii; ++i) {
                    const row = decodedRows[i];
                    const requirementStart = requirementsForChunk?.length ?? 0;
                    const expression = row.expression.length > 0 ?
                        row.expression :
                        decodeUtf8Bytes(UTF8_FIELD_TEXT_DECODER, row.expressionBytes);
                    const reading = row.reading.length > 0 ?
                        row.reading :
                        (row.readingEqualsExpression === true ?
                            expression :
                            (decodeUtf8Bytes(UTF8_FIELD_TEXT_DECODER, row.readingBytes) || expression));
                    const hasPrecomputedTermContent = hasPrecomputedTermEntryContent(row);
                    let usePrecomputedTermContent = false;
                    let hasMaterializedGlossary = false;
                    const useLeanTermEntryObject = (
                        this._leanCanonicalTermEntryObjects &&
                        requirementsForChunk === null &&
                        hasPrecomputedTermContent
                    );
                        /** @type {import('dictionary-database').DatabaseTermEntry} */
                    const entry = useLeanTermEntryObject ?
                            {
                                expression,
                                reading,
                                definitionTags: '',
                                rules: '',
                                score: row.score,
                                glossary: [],
                                termTags: '',
                                dictionary: dictionaryTitle,
                            } :
                            {
                                expression,
                                reading,
                                definitionTags: row.definitionTags ?? '',
                                rules: row.rules ?? '',
                                score: row.score,
                                glossary: [],
                                termTags: row.termTags ?? '',
                                dictionary: dictionaryTitle,
                            };
                    if (requirementsForChunk === null) {
                        const rowGlossaryJson = this._getFastRowGlossaryJson(row);
                        if (rowGlossaryJson.length > 0) {
                            entry.glossaryJson = rowGlossaryJson;
                        }
                        usePrecomputedTermContent = useRawBytesDirectContent ?
                                hasPrecomputedTermContent :
                                true;
                    } else {
                        const skipGlossaryParse = (
                            this._wasmPassThroughTermContent &&
                            hasPrecomputedTermContent &&
                            (
                                typeof row.glossaryMayContainMedia === 'boolean' ?
                                    !row.glossaryMayContainMedia :
                                    !this._glossaryJsonLikelyContainsMedia(this._getFastRowGlossaryJson(row))
                            )
                        );
                        if (skipGlossaryParse) {
                            usePrecomputedTermContent = true;
                        } else {
                            let glossaryList = null;
                            if (
                                this._skipImageMetadata &&
                                hasPrecomputedTermContent &&
                                this._tryAddFastMediaRequirementsFromFastRow(
                                    row,
                                    entry,
                                    requirementsForChunk,
                                )
                            ) {
                                usePrecomputedTermContent = true;
                            } else if (usePrecomputedContentForMediaRows && hasPrecomputedTermContent) {
                                const contentPayload = this._parseTermEntryContentFromFastRow(row, termFile.filename);
                                entry.rules = contentPayload.rules;
                                entry.definitionTags = contentPayload.definitionTags;
                                entry.termTags = contentPayload.termTags;
                                glossaryList = contentPayload.glossary;
                            } else {
                                const rowGlossaryJson = this._getFastRowGlossaryJson(row);
                                glossaryList = this._parseGlossaryJsonFromFastRow(rowGlossaryJson, termFile.filename);
                            }
                            if (glossaryList !== null) {
                                for (let j = 0, jj = glossaryList.length; j < jj; ++j) {
                                    const glossary = glossaryList[j];
                                    if (typeof glossary !== 'object' || glossary === null || Array.isArray(glossary)) { continue; }
                                    glossaryList[j] = this._formatDictionaryTermGlossaryObject(glossary, entry, requirementsForChunk);
                                }
                                entry.glossary = glossaryList;
                                hasMaterializedGlossary = true;
                            }
                        }
                    }
                    if (typeof row.sequence === 'number') {
                        entry.sequence = row.sequence;
                    }
                    if (
                        usePrecomputedTermContent &&
                        this._wasmPassThroughTermContent &&
                        hasPrecomputedTermContent
                    ) {
                        if (typeof row.termEntryContentHash === 'string' && row.termEntryContentHash.length > 0) {
                            entry.termEntryContentHash = row.termEntryContentHash;
                        }
                        if (Number.isInteger(row.termEntryContentHash1) && Number.isInteger(row.termEntryContentHash2)) {
                            entry.termEntryContentHash1 = /** @type {number} */ (row.termEntryContentHash1);
                            entry.termEntryContentHash2 = /** @type {number} */ (row.termEntryContentHash2);
                        }
                        entry.termEntryContentBytes = row.termEntryContentBytes;
                        if (!enableTermEntryContentDedup && requirementsForChunk !== null) {
                            // Non-deduplicated writes also consume glossaryJson.
                            // Preserve the parser's canonical glossary instead of
                            // reconstructing it from an unmaterialized empty array.
                            entry.glossaryJson = JSON.stringify(this._parseTermEntryContentFromFastRow(row, termFile.filename).glossary);
                        }
                    }
                    // Media targets remain mutable until requirement resolution. Do
                    // not cache placeholder paths/metadata as authoritative bytes.
                    // Rows without new requirements can still serialize immediately,
                    // including formatted glossaries with conservative media hints.
                    if (
                        requirementsForChunk === null ||
                        (
                            requirementsForChunk !== null &&
                            requirementsForChunk.length === requirementStart &&
                            !hasPrecomputedTermEntryContent(entry)
                        )
                    ) {
                        if (
                            requirementsForChunk !== null &&
                            !hasMaterializedGlossary &&
                            typeof entry.glossaryJson !== 'string' &&
                            (
                                !hasPrecomputedTermEntryContent(entry)
                            )
                        ) {
                            entry.glossaryJson = this._getFastRowGlossaryJson(row);
                        }
                        this._prepareTermEntrySerialization(
                            entry,
                            enableTermEntryContentDedup,
                            null,
                        );
                    }
                    this._assignPrefixReverseFields(entry, prefixWildcardsSupported);
                    termListChunk[i] = entry;
                }
                importerMaterializationMs += Math.max(0, Date.now() - tMaterializationStart);

                const tChunkSinkStart = Date.now();
                if (streamToChunkHandler) {
                    await /** @type {(termList: import('dictionary-database').DatabaseTermEntry[], requirements: import('dictionary-importer').ImportRequirement[]|null, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} */ (onChunk)(
                        termListChunk,
                        requirementsForChunk,
                        chunkProgress,
                    );
                } else {
                    termList.push(...termListChunk);
                    if (requirements !== null && requirementsForChunk !== null) {
                        for (const requirement of requirementsForChunk) {
                            requirements.push(requirement);
                        }
                    }
                }
                importerChunkSinkMs += Math.max(0, Date.now() - tChunkSinkStart);
            };
            const parserOptions = {
                ...this._termBankExperiments,
                // Baseline storage may retain small definitions in its write
                // queue after the callback returns. Own those bytes before the
                // next parser call resets and reuses the WASM heap.
                copyContentBytes: this._wasmPassThroughTermContent && (
                    !streamToChunkHandler || termContentStorageMode === 'baseline'
                ),
                includeContentMetadata,
                initialContentBytesPerRow: wasmInitialContentBytesPerRow,
                minimalDecode,
                reuseExpressionForReadingDecode: this._wasmReuseExpressionForReadingDecode,
                preallocateChunkRows: this._wasmPreallocateChunkRows,
                skipTagRuleDecode: usePrecomputedContentForMediaRows,
                lazyGlossaryDecode: useLazyGlossaryDecode,
                mediaHintFastScan: useMediaHintFastScan,
                projectImagePaths: useMediaDirectArtifactChunkImport && allowNativeImageProjection,
                deduplicateProjectedMedia: useMediaDirectArtifactChunkImport && this._skipImageMetadata && allowNativeImageProjection,
                validateGlossaryTypes: true,
                computeContentHashes: enableTermEntryContentDedup,
                emitContentSlab: useDirectArtifactChunkImport && enableTermEntryContentDedup,
                emitTokenBinaryContent: useDirectArtifactChunkImport,
                emitTermByteLists: !useDirectArtifactChunkImport,
                prepareLookupIndexes: useDirectArtifactChunkImport,
                prepareLookupRoute: useDirectArtifactChunkImport && this._prepareExactLookupRoute,
                omitPreparedPlanStrings: useDirectArtifactChunkImport && this._prepareExactLookupRoute,
                precompressTermContentBlocks: (
                    useDirectArtifactChunkImport &&
                    enableTermEntryContentDedup &&
                    termContentStorageMode === 'raw-bytes' &&
                    lazySourceBatch?.compressed === true &&
                    typeof shouldPrecompressTermContent === 'function' &&
                    shouldPrecompressTermContent()
                ),
                ...(typeof shouldPrecompressTermContent === 'function' ? {shouldPrecompressTermContent} : {}),
                ...(typeof onPipelineStarted === 'function' ? {onPipelineStarted} : {}),
                ...(typeof onWorkersDraining === 'function' ? {onWorkersDraining} : {}),
                ...(lazySourceBatch?.compressed === true && lazySourceBatch.directBlobSource ? {directBlobSource: lazySourceBatch.directBlobSource} : {}),
                maxPendingChunks: useDirectArtifactChunkImport ? 2 : 1,
            };
            const parseTermBankChunks = useDirectArtifactChunkImport ? parseTermBankWithWasmColumnChunks : parseTermBankWithWasmChunks;
            let usedParallelParser = false;
            if (useDirectArtifactChunkImport && (!useMediaPipeline || useMediaDirectArtifactChunkImport)) {
                if (lazySourceBatch !== null) {
                    usedParallelParser = lazySourceBatch.compressed === true ?
                        await parseTermBankWithWasmColumnChunksParallelCompressedLazy(
                            /** @type {Array<() => Promise<{bytes: Uint8Array, compressionMethod: 0|8, compressedSize: number, uncompressedSize: number, signature: number, filename: string}>>} */ (lazySourceBatch.loaders),
                            lazySourceBatch.estimatedByteLengths,
                            version,
                            handleParsedChunk,
                            parserOptions,
                            () => this._isCancelled(),
                        ) :
                        await parseTermBankWithWasmColumnChunksParallelLazy(
                            /** @type {Array<() => Promise<Uint8Array>>} */ (lazySourceBatch.loaders),
                            lazySourceBatch.estimatedByteLengths,
                            version,
                            handleParsedChunk,
                            parserOptions,
                            () => this._isCancelled(),
                        );
                } else if (deferredSourceBatch !== null) {
                    usedParallelParser = await parseTermBankWithWasmColumnChunksParallelDeferred(
                        deferredSourceBatch.promises,
                        deferredSourceBatch.estimatedByteLengths,
                        version,
                        handleParsedChunk,
                        parserOptions,
                        () => this._isCancelled(),
                    );
                } else if (Array.isArray(bytes)) {
                    usedParallelParser = await parseTermBankWithWasmColumnChunksParallel(
                        bytes,
                        version,
                        handleParsedChunk,
                        parserOptions,
                        () => this._isCancelled(),
                    );
                }
            }
            const parallelParserSkipReason = usedParallelParser ? null : consumeLastParallelParserSkipReason();
            if (!usedParallelParser && lazySourceBatch !== null) {
                throw new Error(`Import-wide parallel parser unavailable (${parallelParserSkipReason ?? 'unknown'})`);
            }
            if (!usedParallelParser && deferredSourceBatch !== null) {
                sourceByteArrays = await deferredSourceBatch.readAll();
                if (!sourceByteArrays.every((sourceBytes) => getJsonArrayContentSpan(sourceBytes) !== null)) {
                    throw new Error(`Expected a JSON array in '${termFile.filename}'`);
                }
                bytes = sourceByteArrays;
            }
            let usedOverlappedParser = false;
            if (!usedParallelParser) {
                this._mainThreadTermBankWasmActive = true;
                try {
                    usedOverlappedParser = (
                        useDirectArtifactChunkImport &&
                        !useMediaPipeline &&
                        Array.isArray(bytes)
                    ) ?
                        await parseTermBankWithWasmColumnChunksOverlapped(bytes, version, handleParsedChunk, parserOptions) :
                        false;
                    if (!usedOverlappedParser) {
                        await /** @type {typeof parseTermBankWithWasmChunks} */ (parseTermBankChunks)(/** @type {Uint8Array|Uint8Array[]} */ (bytes), version, handleParsedChunk, wasmRowChunkSize, parserOptions);
                    }
                } finally {
                    this._mainThreadTermBankWasmActive = false;
                }
            }
            const parserProfile = consumeLastTermBankWasmParseProfile();
            if (parserProfile !== null && parallelParserSkipReason !== null) {
                Object.assign(parserProfile, {parallelSkipReason: parallelParserSkipReason});
            }
            this._lastFastTermBankReadProfile = {
                parserProfile,
                materializationMs: importerMaterializationMs,
                chunkSinkMs: importerChunkSinkMs,
                chunkCount: importerChunkCount,
                totalRows: importerTotalRows,
            };
        } catch (error) {
            consumeLastTermBankWasmParseProfile();
            throw toError(error);
        }
        return {termList, requirements};
    }

    /**
     * @param {import('@zip.js/zip.js').Entry} termFile
     * @param {string} dictionaryTitle
     * @param {boolean} prefixWildcardsSupported
     * @param {'baseline'|'raw-bytes'} termContentStorageMode
     * @param {(termList: import('dictionary-database').DatabaseTermEntry[], requirements: import('dictionary-importer').ImportRequirement[]|null, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} [onChunk]
     * @param {number} [sharedGlossaryBaseOffset]
     * @param {boolean} [directArtifactChunkImport]
     * @param {number|null} [dictionaryTotalRows]
     * @param {string|null} [artifactTermContentMode]
     * @returns {Promise<{termList: import('dictionary-database').DatabaseTermEntry[], requirements: import('dictionary-importer').ImportRequirement[]|null}>}
     */
    async _readTermBankArtifactFile(termFile, dictionaryTitle, prefixWildcardsSupported, termContentStorageMode, onChunk = void 0, sharedGlossaryBaseOffset = 0, directArtifactChunkImport = false, dictionaryTotalRows = null, artifactTermContentMode = null) {
        this._lastArtifactTermBankReadProfile = null;
        const tReadBytesStart = Date.now();
        const bytes = await this._getData(termFile, new Uint8ArrayWriter());
        const readBytesMs = Math.max(0, Date.now() - tReadBytesStart);
        return await this._decodeTermBankArtifactBytes(bytes, termFile.filename, dictionaryTitle, prefixWildcardsSupported, termContentStorageMode, onChunk, readBytesMs, sharedGlossaryBaseOffset, directArtifactChunkImport, dictionaryTotalRows, artifactTermContentMode);
    }

    /**
     * @param {Uint8Array} bytes
     * @param {string} filename
     * @param {string} dictionaryTitle
     * @param {boolean} prefixWildcardsSupported
     * @param {'baseline'|'raw-bytes'} termContentStorageMode
     * @param {(termList: import('dictionary-database').DatabaseTermEntry[], requirements: import('dictionary-importer').ImportRequirement[]|null, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} [onChunk]
     * @param {number} readBytesMs
     * @param {number} [sharedGlossaryBaseOffset]
     * @param {boolean} [directArtifactChunkImport]
     * @param {number|null} [dictionaryTotalRows]
     * @param {string|null} [artifactTermContentMode]
     * @returns {Promise<{termList: import('dictionary-database').DatabaseTermEntry[], requirements: import('dictionary-importer').ImportRequirement[]|null}>}
     */
    async _decodeTermBankArtifactBytes(bytes, filename, dictionaryTitle, prefixWildcardsSupported, termContentStorageMode, onChunk = void 0, readBytesMs = 0, sharedGlossaryBaseOffset = 0, directArtifactChunkImport = false, dictionaryTotalRows = null, artifactTermContentMode = null) {
        const textDecoder = this._textDecoder;
        if (bytes.byteLength < (TERM_BANK_ARTIFACT_MAGIC_BYTES + 4)) {
            throw new Error(`Invalid term artifact payload in '${filename}': too small`);
        }
        const magic = textDecoder.decode(bytes.subarray(0, TERM_BANK_ARTIFACT_MAGIC_BYTES));
        let artifactVersion = 0;
        switch (magic) {
            case TERM_BANK_ARTIFACT_MAGIC_V5: artifactVersion = 5; break;
            case TERM_BANK_ARTIFACT_MAGIC_V4: artifactVersion = 4; break;
            case TERM_BANK_ARTIFACT_MAGIC_V3: artifactVersion = 3; break;
            case TERM_BANK_ARTIFACT_MAGIC_V2: artifactVersion = 2; break;
            case TERM_BANK_ARTIFACT_MAGIC_V1: artifactVersion = 1; break;
        }
        if (artifactVersion === 0) {
            throw new Error(`Invalid term artifact payload in '${filename}': bad magic`);
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let cursor = TERM_BANK_ARTIFACT_MAGIC_BYTES;
        const rowCount = view.getUint32(cursor, true);
        cursor += 4;
        /** @type {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} */
        let artifactTermRecordPreinternedPlan = null;
        /** @type {Uint32Array|null} */
        let artifactTermRecordStringOffsets = null;
        if (artifactVersion >= 3) {
            if ((cursor + 8) > bytes.byteLength) {
                throw new Error(`Invalid term artifact payload in '${filename}': truncated preinterned header`);
            }
            const stringCount = view.getUint32(cursor, true);
            cursor += 4;
            const stringsBufferLength = view.getUint32(cursor, true);
            cursor += 4;
            const stringLengthsBytes = stringCount * 2;
            const indexBytes = rowCount * 4;
            const indexesStart = cursor + stringLengthsBytes + stringsBufferLength;
            const indexPaddingBytes = artifactVersion >= 5 ? ((-indexesStart) & 3) : 0;
            if ((indexesStart + indexPaddingBytes + indexBytes + indexBytes) > bytes.byteLength) {
                throw new Error(`Invalid term artifact payload in '${filename}': truncated preinterned plan`);
            }
            let stringLengths;
            if (((bytes.byteOffset + cursor) % 2) === 0) {
                stringLengths = new Uint16Array(bytes.buffer, bytes.byteOffset + cursor, stringCount);
                cursor += stringLengthsBytes;
            } else {
                stringLengths = new Uint16Array(stringCount);
                for (let i = 0; i < stringCount; ++i) {
                    stringLengths[i] = view.getUint16(cursor, true);
                    cursor += 2;
                }
            }
            const stringsBuffer = typeof onChunk === 'function' ? bytes.subarray(cursor, cursor + stringsBufferLength) : bytes.slice(cursor, cursor + stringsBufferLength);
            cursor += stringsBufferLength;
            if (artifactVersion >= 5) {
                cursor += (-cursor) & 3;
            }
            let expressionIndexes;
            if (((bytes.byteOffset + cursor) % 4) === 0) {
                expressionIndexes = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, rowCount);
                cursor += indexBytes;
            } else {
                expressionIndexes = new Uint32Array(rowCount);
                for (let i = 0; i < rowCount; ++i) {
                    expressionIndexes[i] = view.getUint32(cursor, true);
                    cursor += 4;
                }
            }
            let readingIndexes;
            if (((bytes.byteOffset + cursor) % 4) === 0) {
                readingIndexes = new Uint32Array(bytes.buffer, bytes.byteOffset + cursor, rowCount);
                cursor += indexBytes;
            } else {
                readingIndexes = new Uint32Array(rowCount);
                for (let i = 0; i < rowCount; ++i) {
                    readingIndexes[i] = view.getUint32(cursor, true);
                    cursor += 4;
                }
            }
            artifactTermRecordPreinternedPlan = {stringLengths, stringsBuffer, expressionIndexes, readingIndexes};
            if (artifactVersion >= 4) {
                artifactTermRecordStringOffsets = new Uint32Array(stringCount + 1);
                let stringOffset = 0;
                for (let i = 0; i < stringCount; ++i) {
                    artifactTermRecordStringOffsets[i] = stringOffset;
                    stringOffset += stringLengths[i];
                }
                artifactTermRecordStringOffsets[stringCount] = stringOffset;
                if (stringOffset !== stringsBuffer.byteLength) {
                    throw new Error(`Invalid term artifact payload in '${filename}': preinterned string table length mismatch`);
                }
            }
        }
        const streamToChunkHandler = typeof onChunk === 'function';
        /** @type {import('dictionary-database').DatabaseTermEntry[]} */
        const termList = streamToChunkHandler && directArtifactChunkImport ? [] : (streamToChunkHandler ? [] : new Array(rowCount));
        /** @type {Uint8Array[]} */
        let chunkExpressionBytes = [];
        /** @type {Uint8Array[]} */
        let chunkReadingBytes = [];
        /** @type {boolean[]|Uint8Array} */
        let chunkReadingEqualsExpression = [];
        /** @type {number[]|Int32Array|Float64Array} */
        let chunkScores = [];
        /** @type {(number|undefined)[]|Int32Array|Float64Array} */
        let chunkSequences = [];
        /** @type {Uint8Array[]} */
        let chunkContentBytes = [];
        /** @type {number[]|Uint32Array} */
        let chunkContentHash1 = [];
        /** @type {number[]|Uint32Array} */
        let chunkContentHash2 = [];
        /** @type {(string|null)[]|null} */
        let chunkContentDictNames = null;
        let termRecordPlanBuilder = artifactTermRecordPreinternedPlan === null ? createArtifactTermRecordPreinternedPlanBuilder() : null;
        const chunkSize = TERM_ARTIFACT_ROW_CHUNK_SIZE;
        /** @type {number[]|Uint32Array} */
        let termRecordExpressionIndexes = [];
        /** @type {number[]|Uint32Array} */
        let termRecordReadingIndexes = [];
        const usePreallocatedTermRecordIndexes = streamToChunkHandler;
        let termRecordChunkIndex = 0;
        let chunkRowCount = 0;
        /** @type {string|null|undefined} */
        let chunkUniformContentDictName = void 0;
        if (directArtifactChunkImport) {
            chunkExpressionBytes = createSparseArray(chunkSize);
            chunkReadingBytes = createSparseArray(chunkSize);
            chunkReadingEqualsExpression = new Uint8Array(chunkSize);
            chunkScores = new Int32Array(chunkSize);
            chunkSequences = new Int32Array(chunkSize);
            chunkSequences.fill(-1);
            chunkContentBytes = createSparseArray(chunkSize);
            chunkContentHash1 = new Uint32Array(chunkSize);
            chunkContentHash2 = new Uint32Array(chunkSize);
        }
        if (usePreallocatedTermRecordIndexes) {
            termRecordExpressionIndexes = new Uint32Array(chunkSize);
            termRecordReadingIndexes = new Uint32Array(chunkSize);
        }
        const chunkCount = Math.max(1, Math.ceil(rowCount / Math.max(1, chunkSize)));
        let chunkIndex = 0;
        /**
         * @param {number} streamedRowCount
         * @param {import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null} termRecordPreinternedPlan
         * @returns {{dictionary: string, rowCount: number, dictionaryTotalRows?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: Uint8Array, scoreList: Int32Array|Float64Array, sequenceList: Int32Array|Float64Array, contentBytesList: Uint8Array[], contentHash1List: Uint32Array, contentHash2List: Uint32Array, contentDictNameList: ((string|null)[]|null), uniformContentDictName?: string|null, termRecordPreinternedPlan: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}}
         */
        const createDirectArtifactChunkPayload = (streamedRowCount, termRecordPreinternedPlan) => {
            const useFullChunkArrays = streamedRowCount === chunkSize;
            return {
                dictionary: dictionaryTitle,
                rowCount: streamedRowCount,
                dictionaryTotalRows: typeof dictionaryTotalRows === 'number' ? dictionaryTotalRows : void 0,
                expressionBytesList: useFullChunkArrays ? chunkExpressionBytes : chunkExpressionBytes.slice(0, streamedRowCount),
                readingBytesList: useFullChunkArrays ? chunkReadingBytes : chunkReadingBytes.slice(0, streamedRowCount),
                readingEqualsExpressionList: /** @type {Uint8Array} */ (
                    useFullChunkArrays ? chunkReadingEqualsExpression : /** @type {Uint8Array} */ (chunkReadingEqualsExpression).subarray(0, streamedRowCount)
                ),
                scoreList: /** @type {Int32Array|Float64Array} */ (
                    useFullChunkArrays ? chunkScores : /** @type {Int32Array|Float64Array} */ (chunkScores).subarray(0, streamedRowCount)
                ),
                sequenceList: /** @type {Int32Array|Float64Array} */ (
                    useFullChunkArrays ? chunkSequences : /** @type {Int32Array|Float64Array} */ (chunkSequences).subarray(0, streamedRowCount)
                ),
                contentBytesList: useFullChunkArrays ? chunkContentBytes : chunkContentBytes.slice(0, streamedRowCount),
                contentHash1List: /** @type {Uint32Array} */ (
                    useFullChunkArrays ? chunkContentHash1 : /** @type {Uint32Array} */ (chunkContentHash1).subarray(0, streamedRowCount)
                ),
                contentHash2List: /** @type {Uint32Array} */ (
                    useFullChunkArrays ? chunkContentHash2 : /** @type {Uint32Array} */ (chunkContentHash2).subarray(0, streamedRowCount)
                ),
                contentDictNameList: chunkContentDictNames === null ?
null :
(
                    useFullChunkArrays ? chunkContentDictNames : chunkContentDictNames.slice(0, streamedRowCount)
                ),
                uniformContentDictName: chunkUniformContentDictName,
                termRecordPreinternedPlan,
            };
        };
        const tDecodeRowsStart = Date.now();
        let decodeRowsMs = 0;
        const reverseRowsMs = 0;
        let importerChunkSinkMs = 0;
        const metadataRebaseMs = 0;
        const collectArtifactRowProfile = this._debugImportLogging;
        let readingEqualsExpressionCount = 0;
        let sequencePresentCount = 0;
        let zeroScoreCount = 0;
        let nonZeroScoreCount = 0;
        let sharedGlossaryRowCount = 0;
        let contentLengthExtendedCount = 0;
        let contentLengthTotal = 0;
        let expressionLengthTotal = 0;
        let readingLengthTotal = 0;
        const zeroBaseSharedGlossaryContentDictName = (
            termContentStorageMode === 'raw-bytes' &&
            sharedGlossaryBaseOffset === 0 &&
            (
                artifactTermContentMode === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME ||
                artifactTermContentMode === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME
            )
        ) ?
artifactTermContentMode :
null;
        for (let i = 0; i < rowCount; ++i) {
            /** @type {Uint8Array} */
            let expressionBytes;
            /** @type {Uint8Array} */
            let readingBytes;
            let expressionLength;
            let readingLength;
            let readingMatchesExpression;
            if (artifactVersion >= 4) {
                if (artifactTermRecordPreinternedPlan === null || artifactTermRecordStringOffsets === null) {
                    throw new Error(`Invalid term artifact payload in '${filename}': missing preinterned row strings`);
                }
                const expressionIndex = artifactTermRecordPreinternedPlan.expressionIndexes[i];
                const readingIndex = artifactTermRecordPreinternedPlan.readingIndexes[i];
                const stringLengths = artifactTermRecordPreinternedPlan.stringLengths;
                const stringsBuffer = artifactTermRecordPreinternedPlan.stringsBuffer;
                if (expressionIndex >= stringLengths.length || readingIndex >= stringLengths.length) {
                    throw new Error(`Invalid term artifact payload in '${filename}': preinterned row index out of range`);
                }
                const expressionStart = artifactTermRecordStringOffsets[expressionIndex];
                expressionLength = stringLengths[expressionIndex];
                expressionBytes = stringsBuffer.subarray(expressionStart, expressionStart + expressionLength);
                readingMatchesExpression = expressionIndex === readingIndex || stringLengths[readingIndex] === 0;
                if (readingMatchesExpression) {
                    readingLength = expressionLength;
                    readingBytes = expressionBytes;
                    if (readingIndex !== expressionIndex) {
                        // Aligned v3+ artifacts borrow their index arrays directly
                        // from the caller-owned payload. Normalize the first empty
                        // reading sentinel with copy-on-write instead of changing
                        // the source .mbtb bytes.
                        if (artifactTermRecordPreinternedPlan.readingIndexes.buffer === bytes.buffer) {
                            artifactTermRecordPreinternedPlan.readingIndexes = Uint32Array.from(
                                artifactTermRecordPreinternedPlan.readingIndexes,
                            );
                        }
                        artifactTermRecordPreinternedPlan.readingIndexes[i] = expressionIndex;
                    }
                } else {
                    const readingStart = artifactTermRecordStringOffsets[readingIndex];
                    readingLength = stringLengths[readingIndex];
                    readingBytes = stringsBuffer.subarray(readingStart, readingStart + readingLength);
                }
                if ((cursor + 20) > bytes.byteLength) {
                    throw new Error(`Invalid term artifact payload in '${filename}': truncated row payload`);
                }
            } else {
                if ((cursor + 4) > bytes.byteLength) {
                    throw new Error(`Invalid term artifact payload in '${filename}': truncated expression length`);
                }
                expressionLength = view.getUint32(cursor, true);
                cursor += 4;
                if ((cursor + expressionLength + 4) > bytes.byteLength) {
                    throw new Error(`Invalid term artifact payload in '${filename}': truncated expression`);
                }
                const expressionStart = cursor;
                expressionBytes = bytes.subarray(cursor, cursor + expressionLength);
                cursor += expressionLength;
                readingLength = view.getUint32(cursor, true);
                cursor += 4;
                const trailingRowBytes = artifactVersion >= 2 ? 21 : 20;
                if ((cursor + readingLength + trailingRowBytes) > bytes.byteLength) {
                    throw new Error(`Invalid term artifact payload in '${filename}': truncated row payload`);
                }
                const readingStart = cursor;
                if (artifactVersion >= 2) {
                    const flagsOffset = cursor + readingLength;
                    const rowFlags = bytes[flagsOffset] ?? 0;
                    readingMatchesExpression = (rowFlags & 0x01) !== 0;
                } else {
                    readingMatchesExpression = (
                        readingLength > 0 &&
                        readingLength === expressionLength &&
                        byteRangeEqual(bytes, expressionStart, readingStart, expressionLength)
                    );
                }
                readingBytes = readingMatchesExpression ?
                    expressionBytes :
                    bytes.subarray(cursor, cursor + readingLength);
            }
            if (collectArtifactRowProfile && readingMatchesExpression) {
                ++readingEqualsExpressionCount;
            }
            if (collectArtifactRowProfile) {
                expressionLengthTotal += expressionLength;
                readingLengthTotal += readingLength;
            }
            if (termRecordPlanBuilder !== null) {
                const expressionIndex = termRecordPlanBuilder.internStringBytes(expressionBytes);
                const readingIndex = readingMatchesExpression ?
                    expressionIndex :
                    termRecordPlanBuilder.internStringBytes(readingBytes);
                if (usePreallocatedTermRecordIndexes) {
                    /** @type {Uint32Array} */ (termRecordExpressionIndexes)[termRecordChunkIndex] = expressionIndex >>> 0;
                    /** @type {Uint32Array} */ (termRecordReadingIndexes)[termRecordChunkIndex] = readingIndex >>> 0;
                    ++termRecordChunkIndex;
                } else {
                    /** @type {number[]} */ (termRecordExpressionIndexes).push(expressionIndex);
                    /** @type {number[]} */ (termRecordReadingIndexes).push(readingIndex);
                }
            }
            if (artifactVersion < 4) {
                cursor += readingLength;
            }
            if (artifactVersion >= 2 && artifactVersion < 4) {
                cursor += 1;
            }
            const score = view.getInt32(cursor, true);
            if (collectArtifactRowProfile) {
                if (score === 0) {
                    ++zeroScoreCount;
                } else {
                    ++nonZeroScoreCount;
                }
            }
            cursor += 4;
            const sequenceRaw = view.getInt32(cursor, true);
            if (collectArtifactRowProfile && sequenceRaw >= 0) {
                ++sequencePresentCount;
            }
            cursor += 4;
            const hash1 = view.getUint32(cursor, true);
            cursor += 4;
            const hash2 = view.getUint32(cursor, true);
            cursor += 4;
            const contentLength = view.getUint32(cursor, true);
            if (collectArtifactRowProfile) {
                contentLengthTotal += contentLength;
                if (contentLength > 0xfffd) {
                    ++contentLengthExtendedCount;
                }
            }
            cursor += 4;
            if ((cursor + contentLength) > bytes.byteLength) {
                throw new Error(`Invalid term artifact payload in '${filename}': truncated content bytes`);
            }
            const contentStart = cursor;
            const contentEnd = contentStart + contentLength;
            const sequence = sequenceRaw >= 0 ? sequenceRaw : void 0;
            const artifactContentBytes = bytes.subarray(contentStart, contentEnd);
            let contentBytes = artifactContentBytes;
            /** @type {string|null} */
            let contentDictName = null;
            if (zeroBaseSharedGlossaryContentDictName !== null && contentBytes.byteLength > 0) {
                if (!isValidRawTermContentSharedGlossaryBinary(contentBytes)) {
                    throw new Error(`Invalid term artifact payload in '${filename}': malformed shared glossary content`);
                }
                contentDictName = zeroBaseSharedGlossaryContentDictName;
                if (collectArtifactRowProfile) {
                    ++sharedGlossaryRowCount;
                }
            } else if (termContentStorageMode === 'raw-bytes' && contentBytes.byteLength > 0) {
                const contentInfo = this._normalizeArtifactTermContent(contentBytes, sharedGlossaryBaseOffset, artifactTermContentMode);
                contentBytes = contentInfo.contentBytes;
                contentDictName = contentInfo.contentDictName;
                if ((
                    contentDictName === RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME ||
                    contentDictName === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME
                ) && collectArtifactRowProfile) {
                    ++sharedGlossaryRowCount;
                }
            } else {
                contentBytes = this._normalizeArtifactTermContentBytes(contentBytes, termContentStorageMode);
            }
            let effectiveHash1 = hash1;
            let effectiveHash2 = hash2;
            if (contentBytes !== artifactContentBytes) {
                [effectiveHash1, effectiveHash2] = this._hashEntryContentBytesPair(contentBytes);
            }
            cursor = contentEnd;
            if (streamToChunkHandler) {
                if (directArtifactChunkImport) {
                    chunkExpressionBytes[chunkRowCount] = expressionBytes;
                    chunkReadingBytes[chunkRowCount] = readingBytes;
                    chunkReadingEqualsExpression[chunkRowCount] = readingMatchesExpression ? 1 : 0;
                    chunkScores[chunkRowCount] = score;
                    chunkSequences[chunkRowCount] = typeof sequence === 'number' ? sequence : -1;
                    chunkContentBytes[chunkRowCount] = contentBytes;
                    chunkContentHash1[chunkRowCount] = effectiveHash1 >>> 0;
                    chunkContentHash2[chunkRowCount] = effectiveHash2 >>> 0;
                    if (chunkRowCount === 0) {
                        chunkUniformContentDictName = contentDictName;
                    } else if (chunkUniformContentDictName !== void 0 && contentDictName !== chunkUniformContentDictName) {
                        if (chunkContentDictNames === null) {
                            chunkContentDictNames = createSparseArray(chunkSize);
                            chunkContentDictNames.fill(chunkUniformContentDictName, 0, chunkRowCount);
                        }
                        chunkUniformContentDictName = void 0;
                    }
                    if (chunkContentDictNames !== null) {
                        chunkContentDictNames[chunkRowCount] = contentDictName;
                    }
                    ++chunkRowCount;
                } else {
                    /** @type {import('dictionary-database').DatabaseTermEntry} */
                    const entry = {
                        expression: '',
                        reading: '',
                        readingEqualsExpression: readingMatchesExpression,
                        expressionBytes,
                        readingBytes,
                        expressionReverse: void 0,
                        readingReverse: void 0,
                        definitionTags: null,
                        rules: '',
                        score,
                        glossary: EMPTY_TERM_GLOSSARY,
                        dictionary: dictionaryTitle,
                        termEntryContentHash1: effectiveHash1,
                        termEntryContentHash2: effectiveHash2,
                        termEntryContentBytes: contentBytes,
                        sequence,
                    };
                    if (contentDictName !== null) {
                        entry.termEntryContentDictName = contentDictName;
                    }
                    termList.push(entry);
                }
                const streamedRowCount = directArtifactChunkImport ?
                    chunkRowCount :
                    termList.length;
                if (streamedRowCount >= chunkSize) {
                    const chunkStartRow = (i + 1) - streamedRowCount;
                    const termRecordPreinternedPlan = artifactTermRecordPreinternedPlan !== null ?
                        sliceArtifactTermRecordPreinternedPlan(artifactTermRecordPreinternedPlan, chunkStartRow, streamedRowCount) :
                        (
                            termRecordPlanBuilder !== null ?
                                termRecordPlanBuilder.buildPlan(termRecordExpressionIndexes, termRecordReadingIndexes, streamedRowCount) :
                                null
                        );
                    ++chunkIndex;
                    const tChunkSinkStart = Date.now();
                    /** @type {import('dictionary-database').DatabaseTermEntry[]|{dictionary: string, rowCount: number, dictionaryTotalRows?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, sequenceList: (number|undefined)[]|Int32Array|Float64Array, contentBytesList: Uint8Array[], contentHash1List: number[]|Uint32Array, contentHash2List: number[]|Uint32Array, contentDictNameList: ((string|null)[]|null), uniformContentDictName?: string|null, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}} */
                    const chunkPayload = directArtifactChunkImport ?
                        createDirectArtifactChunkPayload(streamedRowCount, termRecordPreinternedPlan) :
                        termList;
                    if (!directArtifactChunkImport) {
                        if (termRecordPreinternedPlan === null) {
                            throw new Error(`Invalid term artifact payload in '${filename}': missing preinterned plan`);
                        }
                        setTermRecordPreinternedPlan(termList, termRecordPreinternedPlan);
                    }
                    await /** @type {(termList: import('dictionary-database').DatabaseTermEntry[]|{dictionary: string, rowCount: number, dictionaryTotalRows?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, sequenceList: (number|undefined)[]|Int32Array|Float64Array, contentBytesList: Uint8Array[], contentHash1List?: number[]|Uint32Array, contentHash2List?: number[]|Uint32Array, contentDictNameList: ((string|null)[]|null), uniformContentDictName?: string|null, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}, requirements: import('dictionary-importer').ImportRequirement[]|null, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} */ (onChunk)(chunkPayload, null, {
                        processedRows: i + 1,
                        totalRows: rowCount,
                        chunkIndex,
                        chunkCount,
                    });
                    importerChunkSinkMs += Math.max(0, Date.now() - tChunkSinkStart);
                    if (directArtifactChunkImport) {
                        chunkRowCount = 0;
                    } else {
                        termList.length = 0;
                    }
                    termRecordPlanBuilder = artifactTermRecordPreinternedPlan === null ? createArtifactTermRecordPreinternedPlanBuilder() : null;
                    if (usePreallocatedTermRecordIndexes) {
                        termRecordExpressionIndexes = new Uint32Array(chunkSize);
                        termRecordReadingIndexes = new Uint32Array(chunkSize);
                        termRecordChunkIndex = 0;
                    } else {
                        termRecordExpressionIndexes = [];
                        termRecordReadingIndexes = [];
                    }
                    chunkUniformContentDictName = void 0;
                    chunkContentDictNames = null;
                }
            } else {
                /** @type {import('dictionary-database').DatabaseTermEntry} */
                const entry = {
                    expression: '',
                    reading: '',
                    readingEqualsExpression: readingMatchesExpression,
                    expressionBytes,
                    readingBytes,
                    expressionReverse: void 0,
                    readingReverse: void 0,
                    definitionTags: null,
                    rules: '',
                    score,
                    glossary: EMPTY_TERM_GLOSSARY,
                    dictionary: dictionaryTitle,
                    termEntryContentHash1: effectiveHash1,
                    termEntryContentHash2: effectiveHash2,
                    termEntryContentBytes: contentBytes,
                    sequence,
                };
                if (contentDictName !== null) {
                    entry.termEntryContentDictName = contentDictName;
                }
                termList[i] = entry;
            }
        }
        if (cursor !== bytes.byteLength) {
            throw new Error(`Invalid term artifact payload in '${filename}': trailing bytes after declared rows`);
        }
        decodeRowsMs = Math.max(0, Date.now() - tDecodeRowsStart);
        if (streamToChunkHandler && (directArtifactChunkImport ? chunkRowCount > 0 : termList.length > 0)) {
            const streamedRowCount = directArtifactChunkImport ? chunkRowCount : termList.length;
            const chunkStartRow = rowCount - streamedRowCount;
            const termRecordPreinternedPlan = artifactTermRecordPreinternedPlan !== null ?
                sliceArtifactTermRecordPreinternedPlan(artifactTermRecordPreinternedPlan, chunkStartRow, streamedRowCount) :
                (
                    termRecordPlanBuilder !== null ?
                        termRecordPlanBuilder.buildPlan(termRecordExpressionIndexes, termRecordReadingIndexes, streamedRowCount) :
                        null
                );
            ++chunkIndex;
            const tChunkSinkStart = Date.now();
            /** @type {import('dictionary-database').DatabaseTermEntry[]|{dictionary: string, rowCount: number, dictionaryTotalRows?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, sequenceList: (number|undefined)[]|Int32Array|Float64Array, contentBytesList: Uint8Array[], contentHash1List: number[]|Uint32Array, contentHash2List: number[]|Uint32Array, contentDictNameList: ((string|null)[]|null), uniformContentDictName?: string|null, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}} */
            const chunkPayload = directArtifactChunkImport ?
                createDirectArtifactChunkPayload(streamedRowCount, termRecordPreinternedPlan) :
                termList;
            if (!directArtifactChunkImport) {
                if (termRecordPreinternedPlan === null) {
                    throw new Error(`Invalid term artifact payload in '${filename}': missing preinterned plan`);
                }
                setTermRecordPreinternedPlan(termList, termRecordPreinternedPlan);
            }
            await /** @type {(termList: import('dictionary-database').DatabaseTermEntry[]|{dictionary: string, rowCount: number, dictionaryTotalRows?: number, expressionBytesList: Uint8Array[], readingBytesList: Uint8Array[], readingEqualsExpressionList: boolean[]|Uint8Array, scoreList: number[]|Int32Array|Float64Array, sequenceList: (number|undefined)[]|Int32Array|Float64Array, contentBytesList: Uint8Array[], contentHash1List?: number[]|Uint32Array, contentHash2List?: number[]|Uint32Array, contentDictNameList: ((string|null)[]|null), uniformContentDictName?: string|null, termRecordPreinternedPlan?: import('./term-record-preinterned-plan.js').PreinternedTermRecordPlan|null}, requirements: import('dictionary-importer').ImportRequirement[]|null, progress: {processedRows: number, totalRows: number, chunkIndex: number, chunkCount: number}) => Promise<void>|void} */ (onChunk)(chunkPayload, null, {
                processedRows: rowCount,
                totalRows: rowCount,
                chunkIndex,
                chunkCount,
            });
            importerChunkSinkMs += Math.max(0, Date.now() - tChunkSinkStart);
            if (directArtifactChunkImport) {
                chunkExpressionBytes = [];
                chunkReadingBytes = [];
                chunkReadingEqualsExpression = [];
                chunkScores = [];
                chunkSequences = [];
                chunkContentBytes = [];
                chunkContentDictNames = null;
            } else {
                termList.length = 0;
            }
        } else if (!streamToChunkHandler) {
            if (artifactTermRecordPreinternedPlan !== null) {
                setTermRecordPreinternedPlan(termList, artifactTermRecordPreinternedPlan);
            } else if (termRecordPlanBuilder === null) {
                throw new Error(`Invalid term artifact payload in '${filename}': missing preinterned plan builder`);
            } else {
                setTermRecordPreinternedPlan(termList, termRecordPlanBuilder.buildPlan(termRecordExpressionIndexes, termRecordReadingIndexes));
            }
        }
        this._lastArtifactTermBankReadProfile = {
            readBytesMs,
            decodeRowsMs,
            reverseRowsMs,
            metadataRebaseMs,
            chunkSinkMs: importerChunkSinkMs,
            chunkCount: streamToChunkHandler ? chunkIndex : 0,
            totalRows: rowCount,
            rowChunkSize: chunkSize,
            ...(collectArtifactRowProfile ?
{
    readingEqualsExpressionCount,
    sequencePresentCount,
    zeroScoreCount,
    nonZeroScoreCount,
    sharedGlossaryRowCount,
    contentLengthExtendedCount,
    avgContentLength: rowCount > 0 ? (contentLengthTotal / rowCount) : 0,
    avgExpressionLength: rowCount > 0 ? (expressionLengthTotal / rowCount) : 0,
    avgReadingLength: rowCount > 0 ? (readingLengthTotal / rowCount) : 0,
} :
{}),
        };
        return {termList: streamToChunkHandler ? [] : termList, requirements: null};
    }

    /**
     * @param {Uint8Array} termEntryContentBytes
     * @param {'baseline'|'raw-bytes'} termContentStorageMode
     * @returns {Uint8Array}
     * @throws {Error} If shared-glossary term content is malformed.
     */
    _normalizeArtifactTermContentBytes(termEntryContentBytes, termContentStorageMode) {
        if (termContentStorageMode !== 'raw-bytes' || termEntryContentBytes.byteLength === 0) {
            return termEntryContentBytes;
        }
        const sharedGlossary = isRawTermContentSharedGlossaryBinary(termEntryContentBytes);
        if (sharedGlossary && !isValidRawTermContentSharedGlossaryBinary(termEntryContentBytes)) {
            throw new Error('Malformed shared glossary term content');
        }
        if (
            decodeRawTermContentBinary(termEntryContentBytes, this._textDecoder) !== null ||
            sharedGlossary ||
            isRawTermContentTokenBinary(termEntryContentBytes)
        ) {
            return termEntryContentBytes;
        }
        try {
            const parsedValue = /** @type {unknown} */ (parseJson(decodeUtf8Bytes(this._textDecoder, termEntryContentBytes)));
            const value = /** @type {{rules?: unknown, definitionTags?: unknown, termTags?: unknown, glossary?: unknown}|import('dictionary-data').TermGlossary[]} */ (parsedValue);
            const rules = (!Array.isArray(value) && typeof value.rules === 'string') ? value.rules : '';
            const definitionTags = (!Array.isArray(value) && typeof value.definitionTags === 'string') ? value.definitionTags : '';
            const termTags = (!Array.isArray(value) && typeof value.termTags === 'string') ? value.termTags : '';
            const glossary = Array.isArray(value) ? value : (Array.isArray(value.glossary) ? value.glossary : []);
            const glossaryJsonBytes = this._textEncoder.encode(JSON.stringify(glossary));
            return encodeRawTermContentBinary(
                rules,
                definitionTags,
                termTags,
                glossaryJsonBytes,
                this._textEncoder,
            );
        } catch (_) {
            return termEntryContentBytes;
        }
    }

    /**
     * @param {Uint8Array} termEntryContentBytes
     * @param {number} sharedGlossaryBaseOffset
     * @param {string|null} [artifactTermContentMode]
     * @returns {{contentBytes: Uint8Array, contentDictName: string|null}}
     * @throws {Error} If shared-glossary term content is malformed or cannot be rebased.
     */
    _normalizeArtifactTermContent(termEntryContentBytes, sharedGlossaryBaseOffset = 0, artifactTermContentMode = null) {
        let contentBytes = termEntryContentBytes;
        const sharedGlossary = isRawTermContentSharedGlossaryBinary(contentBytes);
        if (sharedGlossary && !isValidRawTermContentSharedGlossaryBinary(contentBytes)) {
            throw new Error('Malformed shared glossary term content');
        }
        if (sharedGlossary && sharedGlossaryBaseOffset > 0) {
            contentBytes = rebaseRawTermContentSharedGlossaryBinary(contentBytes, sharedGlossaryBaseOffset);
        }
        if (sharedGlossary) {
            const isCompressedSharedGlossary = (
                sharedGlossaryBaseOffset === 0 &&
                artifactTermContentMode === RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME
            );
            return {
                contentBytes,
                contentDictName: isCompressedSharedGlossary ?
                    RAW_TERM_CONTENT_COMPRESSED_SHARED_GLOSSARY_DICT_NAME :
                    RAW_TERM_CONTENT_SHARED_GLOSSARY_DICT_NAME,
            };
        }
        if (decodeRawTermContentBinary(contentBytes, this._textDecoder) !== null) {
            return {contentBytes, contentDictName: RAW_TERM_CONTENT_DICT_NAME};
        }
        const tokenHeader = decodeRawTermContentTokenHeader(contentBytes, this._textDecoder);
        if (
            tokenHeader !== null && (
                isExpressionDependentTokenGlossary(contentBytes, tokenHeader.glossaryJsonOffset, tokenHeader.glossaryJsonLength) ||
                decodeRawTermContentTokenGlossaryJson(
                    contentBytes,
                    tokenHeader.glossaryJsonOffset,
                    tokenHeader.glossaryJsonLength,
                    this._textDecoder,
                ) !== null
            )
        ) {
            return {contentBytes, contentDictName: RAW_TERM_CONTENT_TOKEN_DICT_NAME};
        }
        try {
            const parsedValue = /** @type {unknown} */ (parseJson(decodeUtf8Bytes(this._textDecoder, contentBytes)));
            const value = /** @type {{rules?: unknown, definitionTags?: unknown, termTags?: unknown, glossary?: unknown}|import('dictionary-data').TermGlossary[]} */ (parsedValue);
            const rules = (!Array.isArray(value) && typeof value.rules === 'string') ? value.rules : '';
            const definitionTags = (!Array.isArray(value) && typeof value.definitionTags === 'string') ? value.definitionTags : '';
            const termTags = (!Array.isArray(value) && typeof value.termTags === 'string') ? value.termTags : '';
            const glossary = Array.isArray(value) ? value : (Array.isArray(value.glossary) ? value.glossary : []);
            const glossaryJsonBytes = this._textEncoder.encode(JSON.stringify(glossary));
            return {
                contentBytes: encodeRawTermContentBinary(
                    rules,
                    definitionTags,
                    termTags,
                    glossaryJsonBytes,
                    this._textEncoder,
                ),
                contentDictName: RAW_TERM_CONTENT_DICT_NAME,
            };
        } catch (_) {
            return {contentBytes, contentDictName: null};
        }
    }

    /**
     * @param {string} glossaryJson
     * @returns {boolean}
     */
    _glossaryJsonLikelyContainsMedia(glossaryJson) {
        if (glossaryJson.includes('\\u')) { return true; }
        if (this._glossaryMediaFastScan) {
            return this._glossaryJsonLikelyContainsMediaFast(glossaryJson);
        }
        return /"type"\s*:\s*"image"|"tag"\s*:\s*"img"/.test(glossaryJson);
    }

    /**
     * @param {string} glossaryJson
     * @returns {boolean}
     */
    _glossaryJsonLikelyContainsMediaFast(glossaryJson) {
        if (glossaryJson.includes('\\u')) { return true; }
        const hasTypeImage = glossaryJson.includes('"type"') && glossaryJson.includes('"image"');
        const hasTagImg = glossaryJson.includes('"tag"') && glossaryJson.includes('"img"');
        return hasTypeImage || hasTagImg;
    }

    /**
     * @param {{glossaryJson?: string, glossaryJsonBytes?: Uint8Array}} row
     * @returns {string}
     */
    _getFastRowGlossaryJson(row) {
        if (
            typeof row.glossaryJson === 'string' &&
            (
                row.glossaryJson.length > 0 ||
                !(row.glossaryJsonBytes instanceof Uint8Array)
            )
        ) {
            return row.glossaryJson;
        }
        if (row.glossaryJsonBytes instanceof Uint8Array) {
            const glossaryJson = decodeUtf8Bytes(this._textDecoder, row.glossaryJsonBytes);
            row.glossaryJson = glossaryJson;
            return glossaryJson;
        }
        return '[]';
    }

    /**
     * @param {import('dictionary-database').DatabaseTermEntry} entry
     * @param {boolean} prefixWildcardsSupported
     */
    _assignPrefixReverseFields(entry, prefixWildcardsSupported) {
        if (!prefixWildcardsSupported) {
            return;
        }
        const expressionReverse = this._reverseString(entry.expression);
        entry.expressionReverse = expressionReverse;
        if (this._reuseExpressionReverseForReading && entry.reading === entry.expression) {
            entry.readingReverse = expressionReverse;
            return;
        }
        entry.readingReverse = this._reverseString(entry.reading);
    }

    /**
     * @param {string} value
     * @returns {string}
     */
    _reverseString(value) {
        if (!this._cacheReverseStrings) {
            return this._fastPrefixReverse ?
                reverseUtf16PreserveSurrogates(value) :
                stringReverse(value);
        }
        const cached = this._reverseStringCache.get(value);
        if (typeof cached === 'string') {
            return cached;
        }
        const reversed = this._fastPrefixReverse ?
            reverseUtf16PreserveSurrogates(value) :
            stringReverse(value);
        if (this._reverseStringCache.size >= this._reverseStringCacheMaxEntries) {
            this._reverseStringCache.clear();
        }
        this._reverseStringCache.set(value, reversed);
        return reversed;
    }

    /**
     * @param {string} glossaryJson
     * @param {string} fileName
     * @returns {import('dictionary-data').TermGlossary[]}
     * @throws {Error}
     */
    _parseGlossaryJsonFromFastRow(glossaryJson, fileName) {
        try {
            const glossary = /** @type {unknown} */ (parseJson(glossaryJson));
            return Array.isArray(glossary) ? glossary : [];
        } catch (error) {
            if (error instanceof Error) {
                throw new Error(error.message + ` in '${fileName}'`);
            }
            throw error;
        }
    }

    /**
     * @param {{termEntryContentBytes?: Uint8Array, expression?: string}} row
     * @param {string} fileName
     * @returns {{rules: string, definitionTags: string, termTags: string, glossary: import('dictionary-data').TermGlossary[]}}
     * @throws {Error}
     */
    _parseTermEntryContentFromFastRow(row, fileName) {
        if (!(row.termEntryContentBytes instanceof Uint8Array) || row.termEntryContentBytes.byteLength === 0) {
            throw new Error(`Invalid precomputed term content in '${fileName}': missing content bytes`);
        }
        const termEntryContentBytes = row.termEntryContentBytes;
        try {
            const rawContent = decodeRawTermContentBinary(termEntryContentBytes, this._textDecoder);
            const tokenContent = rawContent ?? decodeRawTermContentTokenBinary(
                termEntryContentBytes,
                this._textDecoder,
                typeof row.expression === 'string' ? row.expression : '',
            );
            if (tokenContent !== null) {
                return {
                    rules: tokenContent.rules,
                    definitionTags: tokenContent.definitionTags,
                    termTags: tokenContent.termTags,
                    glossary: this._parseGlossaryJsonFromFastRow(tokenContent.glossaryJson, fileName),
                };
            }
            const parsedValue = /** @type {unknown} */ (parseJson(decodeUtf8Bytes(this._textDecoder, termEntryContentBytes)));
            const value = /** @type {{rules?: unknown, definitionTags?: unknown, termTags?: unknown, glossary?: unknown}|import('dictionary-data').TermGlossary[]} */ (parsedValue);
            const rules = (!Array.isArray(value) && typeof value.rules === 'string') ? value.rules : '';
            const definitionTags = (!Array.isArray(value) && typeof value.definitionTags === 'string') ? value.definitionTags : '';
            const termTags = (!Array.isArray(value) && typeof value.termTags === 'string') ? value.termTags : '';
            const glossary = Array.isArray(value) ? value : (Array.isArray(value.glossary) ? /** @type {import('dictionary-data').TermGlossary[]} */ (value.glossary) : []);
            return {rules, definitionTags, termTags, glossary};
        } catch (error) {
            if (error instanceof Error) {
                throw new Error(error.message + ` in '${fileName}'`);
            }
            throw error;
        }
    }

    /**
     * @param {import('dictionary-database').DatabaseTermMeta[]|import('dictionary-database').DatabaseKanjiMeta[]} metaList
     * @returns {import('dictionary-importer').SummaryMetaCount}
     */
    _getMetaCounts(metaList) {
        /** @type {Map<string, number>} */
        const countsMap = new Map();
        for (const {mode} of metaList) {
            let count = countsMap.get(mode);
            count = typeof count !== 'undefined' ? count + 1 : 1;
            countsMap.set(mode, count);
        }
        /** @type {import('dictionary-importer').SummaryMetaCount} */
        const counts = {total: metaList.length};
        for (const [key, value] of countsMap.entries()) {
            if (Object.prototype.hasOwnProperty.call(counts, key)) { continue; }
            counts[key] = value;
        }
        return counts;
    }

    /**
     * @template [T=unknown]
     * @param {ImportFileEntry} entry
     * @param {import('@zip.js/zip.js').Writer<T>|import('@zip.js/zip.js').WritableWriter} writer
     * @param {AbortSignal} [signal]
     * @returns {Promise<T>}
     */
    async _getData(entry, writer, signal) {
        signal?.throwIfAborted();
        const entryBytes = /** @type {unknown} */ (Reflect.get(entry, 'bytes'));
        const bytes = entryBytes instanceof Uint8Array ? entryBytes : void 0;
        if (bytes instanceof Uint8Array) {
            if (writer instanceof Uint8ArrayWriter) {
                return /** @type {T} */ (bytes);
            }
            if (writer instanceof TextWriter) {
                return /** @type {T} */ (decodeUtf8Bytes(new TextDecoder(), bytes));
            }
            if (writer instanceof BlobWriter) {
                return /** @type {T} */ (new Blob([bytes]));
            }
            throw new Error(`Unsupported writer for ${entry.filename}`);
        }
        const entryGetData = /** @type {unknown} */ (Reflect.get(entry, 'getData'));
        if (typeof entryGetData !== 'function') {
            throw new Error(`Cannot read ${entry.filename}`);
        }
        const getData = /** @type {(writer: import('@zip.js/zip.js').Writer<T>|import('@zip.js/zip.js').WritableWriter, options?: import('@zip.js/zip.js').EntryGetDataOptions) => Promise<T>} */ (entryGetData);
        // Small text entries otherwise pay worker startup for a few bytes.
        // Apply the bound to every text read, so a later tag bank cannot just
        // defer the startup avoided for index.json. Binary/media reads retain
        // their existing worker policy.
        let useWebWorkers = this._zipUseWebWorkers;
        if (useWebWorkers && writer instanceof TextWriter) {
            const entryMetadata = /** @type {{uncompressedSize?: unknown, compressedSize?: unknown}} */ (/** @type {unknown} */ (entry));
            const uncompressedSize = entryMetadata.uncompressedSize;
            const compressedSize = entryMetadata.compressedSize;
            if (
                typeof uncompressedSize === 'number' && Number.isSafeInteger(uncompressedSize) &&
                uncompressedSize >= 0 && uncompressedSize <= INLINE_TEXT_ENTRY_MAX_BYTES &&
                typeof compressedSize === 'number' && Number.isSafeInteger(compressedSize) &&
                compressedSize >= 0 && compressedSize <= INLINE_TEXT_ENTRY_MAX_BYTES
            ) {
                useWebWorkers = false;
            }
        }
        const read = async (/** @type {AbortSignal|undefined} */ readSignal) => {
            const result = await getData.call(entry, writer, {
                useWebWorkers,
                // zip.js leaves CRC verification disabled unless explicitly requested.
                // Decoded fallbacks must enforce the raw parser's integrity contract.
                checkSignature: true,
                ...(typeof readSignal === 'undefined' ? {} : {signal: readSignal}),
            });
            // zip.js counts bytes actually decoded on the destination stream.
            // A Uint8ArrayWriter may preallocate or pad its returned array, and
            // text decoding can replace invalid UTF-8, so neither result length
            // nor reencoding the result establishes the original ZIP byte size.
            const decodedSize = /** @type {unknown} */ (Reflect.get(writer.writable, 'size'));
            if (typeof decodedSize !== 'undefined') {
                const expectedSize = /** @type {unknown} */ (Reflect.get(entry, 'uncompressedSize'));
                if (typeof expectedSize !== 'undefined' && (
                    typeof expectedSize !== 'number' || !Number.isSafeInteger(expectedSize) || expectedSize < 0 ||
                    typeof decodedSize !== 'number' || !Number.isSafeInteger(decodedSize) || decodedSize !== expectedSize
                )) {
                    throw new DictionarySourceIntegrityError(`ZIP decoded size mismatch in '${entry.filename}'`);
                }
            }
            return result;
        };
        // Explicit signals belong to the source pipeline. Reads outside an
        // import retain their existing no-signal behavior.
        return await (typeof signal === 'undefined' && this._directZipReads !== null ?
            this._directZipReads.read(read) :
            read(signal));
    }

    /**
     * Native decompression avoids worker transport for a bounded one-batch
     * source import. Multi-batch imports keep inflation isolated so it can
     * overlap parser and storage work without blocking their coordinator.
     * @param {TermBankSourcePipeline} sourcePipeline
     * @param {Array<ImportFileEntry|{filename: string}>} termFiles
     * @param {boolean|null} requestedUseWebWorkers
     * @returns {{useWebWorkers: boolean, autoDisabled: boolean, firstBatchFileCount: number, firstBatchEstimatedBytes: number, firstBatchSizeKnown: boolean}}
     */
    _selectSourceZipWorkerPolicy(sourcePipeline, termFiles, requestedUseWebWorkers) {
        const firstBatchPlan = sourcePipeline.getBatchPlan(0);
        const firstBatchFileCount = firstBatchPlan.files.length;
        const firstBatchSizeKnown = firstBatchFileCount > 0 && firstBatchPlan.unknownSizeCount === 0;
        const autoDisabled = (
            requestedUseWebWorkers === null &&
            firstBatchFileCount === termFiles.length &&
            firstBatchSizeKnown &&
            firstBatchPlan.estimatedBytes <= sourcePipeline.batchMaxBytes
        );
        return {
            useWebWorkers: requestedUseWebWorkers ?? !autoDisabled,
            autoDisabled,
            firstBatchFileCount,
            firstBatchEstimatedBytes: firstBatchPlan.estimatedBytes,
            firstBatchSizeKnown,
        };
    }
}
