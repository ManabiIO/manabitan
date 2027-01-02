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

/* eslint no-underscore-dangle: off */

import createZstdModule from './zstd-simd-module.js';

/** @type {import('./zstd-simd-module.js').ZstdModule|null} */
let moduleInstance = null;
/** @type {Promise<WebAssembly.Module|null>|null} */
let initialization = null;
/** @type {WebAssembly.Module|null} */
let compiledModule = null;
/** @typedef {{source: number, sourceCapacity: number, destination: number, destinationCapacity: number, dictionary: number, dictionaryCapacity: number, envelopeHashes: number, prepared: object|null, configuredFastLevel: number, primaryLevelKey: number, levelContexts: Map<number, {cctx: number, configuredFastLevel: number}>}} ContextBuffers */
/** @type {Map<number, ContextBuffers>} */
const contextBuffers = new Map();
/** @type {Array<{dictionary: Uint8Array, byteLength: number, level: number, pointer: number}>} */
const cdictCache = [];
/** @type {Array<{dictionary: Uint8Array, byteLength: number, pointer: number}>} */
const ddictCache = [];
const MAX_CACHED_DICTS = 8;
const MAX_SECONDARY_LEVEL_CCTXS = 8;
const MIN_CACHED_DICT_BYTES = 1024;
const MAX_RETAINED_DECODE_BUFFER_BYTES = 4 * 1024 * 1024 + 65536;
const TERM_CONTENT_BLOCK_ENVELOPE_BYTES = 12;
const ZSTD_RESET_SESSION_AND_PARAMETERS = 3;
const ZSTD_C_COMPRESSION_LEVEL = 100;
const ZSTD_C_WINDOW_LOG = 101;
const ZSTD_C_HASH_LOG = 102;
const ZSTD_C_CHAIN_LOG = 103;
const ZSTD_C_SEARCH_LOG = 104;
const ZSTD_C_MIN_MATCH = 105;
const ZSTD_C_STRATEGY = 107;
const ZSTD_C_LITERAL_COMPRESSION_MODE = 1002;
const ZSTD_C_USE_ROW_MATCH_FINDER = 1011;
const ZSTD_LCM_HUFFMAN = 1;
const ZSTD_PS_DISABLE = 2;
const ZSTD_STRATEGY_DFAST = 2;
const FAST_HUFFMAN_BALANCED_SENTINEL = -102;
const FAST_HUFFMAN_AGGRESSIVE_SENTINEL = -104;
const FAST_HUFFMAN_MAX_SPEED_SENTINEL = -108;
const LARGE_LEVEL1_HASH_LOG_THRESHOLD_BYTES = 64 * 1024;
// Cover the full 2 MiB compact columnar block target.
// Zstd bounds the effective window by the input size for smaller frames.
const LARGE_LEVEL4_WINDOW_LOG = 21;
const LARGE_LEVEL1_HASH_LOG = 15;
const LARGE_LEVEL1_MIN_MATCH = 6;
const LARGE_LEVEL4_COMPRESSION_LEVEL = 2;
const LARGE_LEVEL4_HASH_LOG = 18;
const LARGE_LEVEL4_CHAIN_LOG = 17;
const LARGE_LEVEL4_SEARCH_LOG = 1;
const LARGE_LEVEL4_MIN_MATCH = 5;
const FAST_BLOCK_HASH_LOG = 14;
const FAST_BLOCK_MIN_MATCH = 7;
const DICTLESS_LARGE_HIGH_LEVEL_MIN_BYTES = 1024 * 1024;
const DICTLESS_LARGE_HIGH_LEVEL_MIN_LEVEL = 16;
const LARGE_HIGH_LEVEL_WINDOW_LOG_MIN_BYTES = 8 * 1024 * 1024;
const LARGE_HIGH_LEVEL_WINDOW_LOG_MIN_LEVEL = 19;
const LARGE_HIGH_LEVEL_WINDOW_LOG = 24;

/**
 * Returns true when `dictionary` is a formatted Zstandard dictionary
 * (`0xEC30A437` magic) carrying a non-zero dictionary ID.
 * @param {Uint8Array|null} dictionary
 * @returns {boolean}
 */
function isFormattedZstdDictionary(dictionary) {
    return (
        dictionary instanceof Uint8Array &&
        dictionary.byteLength >= 8 &&
        dictionary[0] === 0x37 &&
        dictionary[1] === 0xa4 &&
        dictionary[2] === 0x30 &&
        dictionary[3] === 0xec &&
        (dictionary[4] | dictionary[5] | dictionary[6] | dictionary[7]) !== 0
    );
}

/**
 * Returns true when the Zstandard frame header at `[offset, offset + length)`
 * specifies `Dictionary_ID_flag === 0` (dictless frame).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} length
 * @returns {boolean}
 */
function isDictlessZstdFrame(bytes, offset, length) {
    return (
        length >= 5 &&
        bytes[offset] === 0x28 &&
        bytes[offset + 1] === 0xb5 &&
        bytes[offset + 2] === 0x2f &&
        bytes[offset + 3] === 0xfd &&
        (bytes[offset + 4] & 0x03) === 0
    );
}

/**
 * @param {string} path
 * @param {WebAssembly.Imports} imports
 * @returns {Promise<WebAssembly.WebAssemblyInstantiatedSource>}
 */
async function instantiateZstdModule(path, imports) {
    const response = await fetch(path, {credentials: 'same-origin'});
    if (!response.ok) { throw new Error(`Failed to load Zstd WASM: ${response.status}`); }
    if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
            return await WebAssembly.instantiateStreaming(response.clone(), imports);
        } catch { /* Fall back for servers which do not use the WASM MIME type. */ }
    }
    return await WebAssembly.instantiate(await response.arrayBuffer(), imports);
}

/**
 * Initializes a private native instance and retains its immutable compiled code
 * so compression workers can instantiate it without loading the same asset.
 * @param {string} [path='/lib/zstd.wasm']
 * @param {WebAssembly.Module} [suppliedModule]
 * @returns {Promise<WebAssembly.Module|null>}
 * @throws {Error} If the module cannot be initialized.
 */
export async function init(path = '/lib/zstd.wasm', suppliedModule) {
    if (moduleInstance !== null) { return compiledModule; }
    if (initialization !== null) { return await initialization; }
    initialization = (async () => {
        /** @type {WebAssembly.Module|null} */
        let initializedModule = null;
        /** @type {(reason: unknown) => void} */
        let rejectInitializationFailure = () => {};
        /** @type {Promise<never>} */
        const failure = new Promise((resolve, reject) => {
            rejectInitializationFailure = reject;
        });
        const loading = createZstdModule({
            locateFile(fileName) {
                return fileName.endsWith('.wasm') ? path : fileName;
            },
            instantiateWasm(imports, receiveInstance) {
                const pending = typeof suppliedModule === 'undefined' ?
                    instantiateZstdModule(path, imports) :
                    WebAssembly.instantiate(suppliedModule, imports).then((instance) => ({instance, module: suppliedModule}));
                void pending.then(({instance, module}) => {
                    initializedModule = module;
                    receiveInstance(instance, module);
                }).catch(rejectInitializationFailure);
                return {};
            },
        });
        // Emscripten's callback hook has no asynchronous rejection channel.
        // Join its success promise with our load/instantiation failures so the
        // same retryable initializer also settles failures before the callback.
        moduleInstance = await Promise.race([loading, failure]);
        compiledModule = initializedModule;
        return compiledModule;
    })();
    try {
        return await initialization;
    } catch (error) {
        initialization = null;
        throw error;
    }
}

/**
 * @returns {import('./zstd-simd-module.js').ZstdModule}
 * @throws {Error} If the module is not initialized.
 */
function getModule() {
    if (moduleInstance === null) { throw new Error('Zstd WASM is not initialized'); }
    return moduleInstance;
}

/**
 * @param {number} code
 * @throws {Error} If Zstd reports an error result.
 */
function checkResult(code) {
    if (getModule()._ZSTD_isError(code) !== 0) {
        throw new Error(`Zstd operation failed with code ${code}`);
    }
}

/**
 * @param {import('./zstd-simd-module.js').ZstdModule} module
 * @param {Uint8Array} dictionary
 * @param {number} level
 * @returns {number}
 */
function getOrCreateCDict(module, dictionary, level) {
    if (
        typeof module._ZSTD_createCDict !== 'function' ||
        typeof module._ZSTD_compress_usingCDict !== 'function' ||
        dictionary.byteLength < MIN_CACHED_DICT_BYTES
    ) {
        return 0;
    }
    for (let i = 0; i < cdictCache.length; ++i) {
        const entry = cdictCache[i];
        if (entry.dictionary === dictionary && entry.byteLength === dictionary.byteLength && entry.level === level) {
            if (i > 0) {
                cdictCache.splice(i, 1);
                cdictCache.unshift(entry);
            }
            return entry.pointer;
        }
    }
    const dictPointer = module._malloc(dictionary.byteLength);
    if (dictPointer === 0) { return 0; }
    let pointer = 0;
    try {
        module.HEAPU8.set(dictionary, dictPointer);
        pointer = module._ZSTD_createCDict(dictPointer, dictionary.byteLength, level);
    } finally {
        module._free(dictPointer);
    }
    if (pointer === 0) { return 0; }
    cdictCache.unshift({dictionary, byteLength: dictionary.byteLength, level, pointer});
    while (cdictCache.length > MAX_CACHED_DICTS) {
        const evicted = cdictCache.pop();
        if (typeof evicted !== 'undefined' && typeof module._ZSTD_freeCDict === 'function') {
            module._ZSTD_freeCDict(evicted.pointer);
        }
    }
    return pointer;
}

/**
 * @param {import('./zstd-simd-module.js').ZstdModule} module
 * @param {Uint8Array|null} dictionary
 * @returns {number}
 */
function getOrCreateDDict(module, dictionary) {
    if (
        dictionary === null ||
        typeof module._ZSTD_createDDict !== 'function' ||
        typeof module._ZSTD_decompress_usingDDict !== 'function' ||
        dictionary.byteLength < MIN_CACHED_DICT_BYTES
    ) {
        return 0;
    }
    for (let i = 0; i < ddictCache.length; ++i) {
        const entry = ddictCache[i];
        if (entry.dictionary === dictionary && entry.byteLength === dictionary.byteLength) {
            if (i > 0) {
                ddictCache.splice(i, 1);
                ddictCache.unshift(entry);
            }
            return entry.pointer;
        }
    }
    const dictPointer = module._malloc(dictionary.byteLength);
    if (dictPointer === 0) { return 0; }
    let pointer = 0;
    try {
        module.HEAPU8.set(dictionary, dictPointer);
        pointer = module._ZSTD_createDDict(dictPointer, dictionary.byteLength);
    } finally {
        module._free(dictPointer);
    }
    if (pointer === 0) { return 0; }
    ddictCache.unshift({dictionary, byteLength: dictionary.byteLength, pointer});
    while (ddictCache.length > MAX_CACHED_DICTS) {
        const evicted = ddictCache.pop();
        if (typeof evicted !== 'undefined' && typeof module._ZSTD_freeDDict === 'function') {
            module._ZSTD_freeDDict(evicted.pointer);
        }
    }
    return pointer;
}

/**
 * Resolves Wave 15 fast negative-level Zstd profiles that keep RFC 8878 Huffman
 * literal compression enabled (`ZSTD_c_literalCompressionMode = 1`).
 * @param {number} level
 * @returns {{compressionLevel: number, hashLog: number, minMatch: number, configKey: number}|null}
 */
function resolveFastHuffmanProfile(level) {
    if (level === FAST_HUFFMAN_BALANCED_SENTINEL) {
        return {compressionLevel: -2, hashLog: 13, minMatch: 5, configKey: 4102};
    }
    if (level === FAST_HUFFMAN_AGGRESSIVE_SENTINEL) {
        return {compressionLevel: -4, hashLog: 12, minMatch: 6, configKey: 4104};
    }
    if (level === FAST_HUFFMAN_MAX_SPEED_SENTINEL) {
        return {compressionLevel: -8, hashLog: 12, minMatch: 7, configKey: 4108};
    }
    return null;
}

/**
 * @param {import('./zstd-simd-module.js').ZstdModule} module
 * @param {number} context
 * @param {{configuredFastLevel: number}} buffers
 * @param {number} level
 * @param {number} [sourceBytes=0]
 * @returns {boolean}
 */
function configureFastDictlessContext(module, context, buffers, level, sourceBytes = 0) {
    const fastHuffman = resolveFastHuffmanProfile(level);
    const wideWindowHighLevel = level >= LARGE_HIGH_LEVEL_WINDOW_LOG_MIN_LEVEL && sourceBytes > LARGE_HIGH_LEVEL_WINDOW_LOG_MIN_BYTES;
    const capLargeLevel1 = level === 1 && sourceBytes > LARGE_LEVEL1_HASH_LOG_THRESHOLD_BYTES;
    const fastLargeLevel4 = level === 4 && sourceBytes > LARGE_LEVEL1_HASH_LOG_THRESHOLD_BYTES;
    const disableRowMatchFinder = level === 6;
    if (
        (level > -1 && fastHuffman === null && !wideWindowHighLevel && !capLargeLevel1 && !fastLargeLevel4 && !disableRowMatchFinder) ||
        typeof module._ZSTD_CCtx_reset !== 'function' ||
        typeof module._ZSTD_CCtx_setParameter !== 'function' ||
        typeof module._ZSTD_compress2 !== 'function'
    ) {
        buffers.configuredFastLevel = 0;
        return false;
    }
    let configKey = level;
    if (fastHuffman !== null) {
        configKey = fastHuffman.configKey;
    } else if (wideWindowHighLevel) {
        configKey = 3000 + level;
    } else if (disableRowMatchFinder) {
        configKey = 2000 + level;
    } else if (fastLargeLevel4) {
        configKey = 1004;
    } else if (capLargeLevel1) {
        configKey = 1001;
    }
    if (buffers.configuredFastLevel === configKey) {
        return true;
    }
    let ok = module._ZSTD_isError(module._ZSTD_CCtx_reset(context, ZSTD_RESET_SESSION_AND_PARAMETERS)) === 0;
    if (ok && fastHuffman !== null) {
        ok = (
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_COMPRESSION_LEVEL, fastHuffman.compressionLevel)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_HASH_LOG, fastHuffman.hashLog)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_MIN_MATCH, fastHuffman.minMatch)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_LITERAL_COMPRESSION_MODE, ZSTD_LCM_HUFFMAN)) === 0
        );
    } else if (ok && wideWindowHighLevel) {
        ok = (
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_COMPRESSION_LEVEL, level)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_WINDOW_LOG, LARGE_HIGH_LEVEL_WINDOW_LOG)) === 0
        );
    } else if (ok && fastLargeLevel4) {
        ok = (
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_COMPRESSION_LEVEL, LARGE_LEVEL4_COMPRESSION_LEVEL)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_WINDOW_LOG, LARGE_LEVEL4_WINDOW_LOG)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_STRATEGY, ZSTD_STRATEGY_DFAST)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_HASH_LOG, LARGE_LEVEL4_HASH_LOG)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_CHAIN_LOG, LARGE_LEVEL4_CHAIN_LOG)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_SEARCH_LOG, LARGE_LEVEL4_SEARCH_LOG)) === 0 &&
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_MIN_MATCH, LARGE_LEVEL4_MIN_MATCH)) === 0
        );
    } else if (ok) {
        ok = (
            module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_COMPRESSION_LEVEL, level)) === 0 &&
            (disableRowMatchFinder ?
                module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_USE_ROW_MATCH_FINDER, ZSTD_PS_DISABLE)) === 0 :
                (
                    module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_HASH_LOG, capLargeLevel1 ? LARGE_LEVEL1_HASH_LOG : FAST_BLOCK_HASH_LOG)) === 0 &&
                    module._ZSTD_isError(module._ZSTD_CCtx_setParameter(context, ZSTD_C_MIN_MATCH, capLargeLevel1 ? LARGE_LEVEL1_MIN_MATCH : FAST_BLOCK_MIN_MATCH)) === 0
                ))
        );
    }
    if (!ok) {
        buffers.configuredFastLevel = 0;
        return false;
    }
    buffers.configuredFastLevel = configKey;
    return true;
}

/**
 * @param {import('./zstd-simd-module.js').ZstdModule} module
 * @param {number} primaryContext
 * @param {ContextBuffers} buffers
 * @param {number} level
 * @param {number} sourceBytes
 * @returns {{cctx: number, state: {configuredFastLevel: number}, useFastCompress2: boolean}}
 */
function resolveDictlessCompressTarget(module, primaryContext, buffers, level, sourceBytes) {
    const fastHuffman = resolveFastHuffmanProfile(level);
    const wideWindowHighLevel = level >= LARGE_HIGH_LEVEL_WINDOW_LOG_MIN_LEVEL && sourceBytes > LARGE_HIGH_LEVEL_WINDOW_LOG_MIN_BYTES;
    const capLargeLevel1 = level === 1 && sourceBytes > LARGE_LEVEL1_HASH_LOG_THRESHOLD_BYTES;
    const fastLargeLevel4 = level === 4 && sourceBytes > LARGE_LEVEL1_HASH_LOG_THRESHOLD_BYTES;
    const disableRowMatchFinder = level === 6;
    let fastKey = 0;
    if (fastHuffman !== null) {
        fastKey = fastHuffman.configKey;
    } else if (wideWindowHighLevel) {
        fastKey = 3000 + level;
    } else if (disableRowMatchFinder) {
        fastKey = 2000 + level;
    } else if (fastLargeLevel4) {
        fastKey = 1004;
    } else if (capLargeLevel1) {
        fastKey = 1001;
    } else if (level <= -1) {
        fastKey = level;
    }
    const cacheKey = fastKey !== 0 ? fastKey : (10000 + level);
    let targetCctx = primaryContext;
    /** @type {{configuredFastLevel: number}} */
    let targetState = buffers;
    if (buffers.primaryLevelKey === 0 || buffers.primaryLevelKey === cacheKey) {
        buffers.primaryLevelKey = cacheKey;
    } else {
        let entry = buffers.levelContexts.get(cacheKey);
        if (typeof entry === 'undefined' && buffers.levelContexts.size < MAX_SECONDARY_LEVEL_CCTXS) {
            const extra = module._ZSTD_createCCtx();
            if (extra !== 0) {
                entry = {cctx: extra, configuredFastLevel: 0};
                buffers.levelContexts.set(cacheKey, entry);
            }
        }
        if (typeof entry !== 'undefined') {
            targetCctx = entry.cctx;
            targetState = entry;
        } else {
            buffers.primaryLevelKey = cacheKey;
            buffers.configuredFastLevel = 0;
        }
    }
    const useFastCompress2 = configureFastDictlessContext(module, targetCctx, targetState, level, sourceBytes);
    if (!useFastCompress2) { targetState.configuredFastLevel = 0; }
    return {cctx: targetCctx, state: targetState, useFastCompress2};
}

/**
 * @param {number} context
 * @param {number} sourceSize
 * @param {number} destinationSize
 * @param {number} dictionarySize
 * @returns {ContextBuffers}
 * @throws {Error} If a required buffer cannot be allocated.
 */
function ensureContextBuffers(context, sourceSize, destinationSize, dictionarySize) {
    const module = getModule();
    let buffers = contextBuffers.get(context);
    if (typeof buffers === 'undefined') {
        buffers = {source: 0, sourceCapacity: 0, destination: 0, destinationCapacity: 0, dictionary: 0, dictionaryCapacity: 0, envelopeHashes: 0, prepared: null, configuredFastLevel: 0, primaryLevelKey: 0, levelContexts: new Map()};
        contextBuffers.set(context, buffers);
    }
    // Invalidate the previous operation before any copy, free or allocation.
    // The retained buffer object itself is reused, even when its pointers change.
    buffers.prepared = null;
    if (buffers.sourceCapacity < sourceSize) {
        if (buffers.source !== 0) { module._free(buffers.source); }
        buffers.source = 0;
        buffers.sourceCapacity = 0;
        buffers.source = module._malloc(sourceSize);
        if (buffers.source === 0) { throw new Error('Failed to allocate Zstd source buffer'); }
        buffers.sourceCapacity = sourceSize;
    }
    if (buffers.destinationCapacity < destinationSize) {
        if (buffers.destination !== 0) { module._free(buffers.destination); }
        buffers.destination = 0;
        buffers.destinationCapacity = 0;
        buffers.destination = module._malloc(destinationSize);
        if (buffers.destination === 0) { throw new Error('Failed to allocate Zstd destination buffer'); }
        buffers.destinationCapacity = destinationSize;
    }
    if (buffers.dictionaryCapacity < dictionarySize) {
        if (buffers.dictionary !== 0) { module._free(buffers.dictionary); }
        buffers.dictionary = 0;
        buffers.dictionaryCapacity = 0;
        buffers.dictionary = module._malloc(dictionarySize);
        if (buffers.dictionary === 0) { throw new Error('Failed to allocate Zstd dictionary buffer'); }
        buffers.dictionaryCapacity = dictionarySize;
    }
    return buffers;
}

/** @param {number} context */
function releaseContextBuffers(context) {
    const buffers = contextBuffers.get(context);
    if (typeof buffers === 'undefined') { return; }
    buffers.prepared = null;
    const module = getModule();
    if (buffers.source !== 0) { module._free(buffers.source); }
    if (buffers.destination !== 0) { module._free(buffers.destination); }
    if (buffers.dictionary !== 0) { module._free(buffers.dictionary); }
    if (buffers.envelopeHashes !== 0) { module._free(buffers.envelopeHashes); }
    for (const entry of buffers.levelContexts.values()) {
        if (entry.cctx !== 0) { module._ZSTD_freeCCtx(entry.cctx); }
    }
    buffers.levelContexts.clear();
    contextBuffers.delete(context);
}

/** @returns {number} */
export function createCCtx() { return getModule()._ZSTD_createCCtx(); }

/** @returns {number} */
export function createDCtx() { return getModule()._ZSTD_createDCtx(); }

/**
 * @param {number} context
 * @returns {number}
 */
export function freeCCtx(context) {
    releaseContextBuffers(context);
    return getModule()._ZSTD_freeCCtx(context);
}

/**
 * @param {number} context
 * @returns {number}
 */
export function freeDCtx(context) {
    releaseContextBuffers(context);
    return getModule()._ZSTD_freeDCtx(context);
}

/**
 * @param {Uint8Array} content
 * @param {number} [level=3]
 * @returns {Uint8Array}
 * @throws {Error} If allocation or compression fails.
 */
export function compress(content, level = 3) {
    const module = getModule();
    const bound = module._ZSTD_compressBound(content.byteLength);
    const source = module._malloc(content.byteLength);
    if (source === 0) { throw new Error('Failed to allocate Zstd source buffer'); }
    try {
        const destination = module._malloc(bound);
        if (destination === 0) { throw new Error('Failed to allocate Zstd destination buffer'); }
        try {
            module.HEAPU8.set(content, source);
            let size = -1;
            const setParameter = module._ZSTD_CCtx_setParameter;
            const compress2 = module._ZSTD_compress2;
            const useWideWindow = (
                level >= LARGE_HIGH_LEVEL_WINDOW_LOG_MIN_LEVEL &&
                content.byteLength > LARGE_HIGH_LEVEL_WINDOW_LOG_MIN_BYTES &&
                typeof module._ZSTD_createCCtx === 'function' &&
                typeof setParameter === 'function' &&
                typeof compress2 === 'function' &&
                typeof module._ZSTD_freeCCtx === 'function'
            );
            if (useWideWindow && typeof setParameter === 'function' && typeof compress2 === 'function') {
                const cctx = module._ZSTD_createCCtx();
                if (cctx !== 0) {
                    try {
                        const configured = (
                            module._ZSTD_isError(setParameter(cctx, ZSTD_C_COMPRESSION_LEVEL, level)) === 0 &&
                            module._ZSTD_isError(setParameter(cctx, ZSTD_C_WINDOW_LOG, LARGE_HIGH_LEVEL_WINDOW_LOG)) === 0
                        );
                        if (configured) {
                            size = compress2(
                                cctx,
                                destination,
                                bound,
                                source,
                                content.byteLength,
                            );
                        }
                    } finally {
                        module._ZSTD_freeCCtx(cctx);
                    }
                }
            }
            if (size < 0) {
                size = module._ZSTD_compress(destination, bound, source, content.byteLength, level);
            }
            checkResult(size);
            return module.HEAPU8.slice(destination, destination + size);
        } finally {
            module._free(destination);
        }
    } finally {
        module._free(source);
    }
}

/**
 * @param {number} context
 * @param {Uint8Array} content
 * @param {Uint8Array} dictionary
 * @param {number} [level=3]
 * @returns {Uint8Array}
 */
export function compressUsingDict(context, content, dictionary, level = 3) {
    return compressUsingDictWithPrefix(context, content, dictionary, 0, level);
}

/**
 * Compresses into a retained WASM destination with room before the frame.
 * The returned array owns its bytes, and its prefix is zero-filled so callers
 * can write metadata without making a second copy of the compressed frame.
 * @param {number} context
 * @param {Uint8Array} content
 * @param {Uint8Array} dictionary
 * @param {number} prefixBytes
 * @param {number} [level=3]
 * @param {boolean} [writeBlockEnvelope=false]
 * @returns {Uint8Array}
 * @throws {Error} If allocation or compression fails.
 */
export function compressUsingDictWithPrefix(context, content, dictionary, prefixBytes, level = 3, writeBlockEnvelope = false) {
    if (!Number.isSafeInteger(prefixBytes) || prefixBytes < 0) {
        throw new RangeError('Zstd output prefix must be a non-negative safe integer');
    }
    if (writeBlockEnvelope && prefixBytes !== TERM_CONTENT_BLOCK_ENVELOPE_BYTES) {
        throw new RangeError('Zstd block integrity envelope requires a 12-byte prefix');
    }
    const module = getModule();
    const bound = module._ZSTD_compressBound(content.byteLength);
    const destinationSize = bound + prefixBytes;
    if (!Number.isSafeInteger(destinationSize)) {
        throw new RangeError('Zstd output buffer size exceeds the safe integer range');
    }
    const bypassFormattedDict = (
        level >= DICTLESS_LARGE_HIGH_LEVEL_MIN_LEVEL &&
        content.byteLength >= DICTLESS_LARGE_HIGH_LEVEL_MIN_BYTES &&
        isFormattedZstdDictionary(dictionary)
    );
    const cdict = bypassFormattedDict ? 0 : getOrCreateCDict(module, dictionary, level);
    const useCompressCCtx = cdict === 0 && (bypassFormattedDict || dictionary.byteLength === 0) && typeof module._ZSTD_compressCCtx === 'function';
    const rawDictionaryBytes = cdict !== 0 || useCompressCCtx ? 0 : dictionary.byteLength;
    const buffers = ensureContextBuffers(context, content.byteLength, destinationSize, rawDictionaryBytes);
    module.HEAPU8.set(content, buffers.source);
    if (rawDictionaryBytes > 0) {
        module.HEAPU8.set(dictionary, buffers.dictionary);
    }
    if (prefixBytes > 0 && !writeBlockEnvelope) {
        module.HEAPU8.fill(0, buffers.destination, buffers.destination + prefixBytes);
    }
    const dictlessTarget = useCompressCCtx ?
        resolveDictlessCompressTarget(module, context, buffers, level, content.byteLength) :
        null;
    if (dictlessTarget === null) {
        buffers.configuredFastLevel = 0;
        buffers.primaryLevelKey = 0;
    }
    const useFastCompress2 = dictlessTarget !== null && dictlessTarget.useFastCompress2;
    let size;
    if (cdict !== 0) {
        size = /** @type {NonNullable<typeof module._ZSTD_compress_usingCDict>} */ (module._ZSTD_compress_usingCDict)(
            context,
            buffers.destination + prefixBytes,
            buffers.destinationCapacity - prefixBytes,
            buffers.source,
            content.byteLength,
            cdict,
        );
    } else if (useFastCompress2 && dictlessTarget !== null) {
        size = /** @type {NonNullable<typeof module._ZSTD_compress2>} */ (module._ZSTD_compress2)(
            dictlessTarget.cctx,
            buffers.destination + prefixBytes,
            buffers.destinationCapacity - prefixBytes,
            buffers.source,
            content.byteLength,
        );
    } else if (useCompressCCtx && dictlessTarget !== null) {
        size = /** @type {NonNullable<typeof module._ZSTD_compressCCtx>} */ (module._ZSTD_compressCCtx)(
            dictlessTarget.cctx,
            buffers.destination + prefixBytes,
            buffers.destinationCapacity - prefixBytes,
            buffers.source,
            content.byteLength,
            level,
        );
    } else {
        size = module._ZSTD_compress_usingDict(
            context,
            buffers.destination + prefixBytes,
            buffers.destinationCapacity - prefixBytes,
            buffers.source,
            content.byteLength,
            buffers.dictionary,
            dictionary.byteLength,
            level,
        );
    }
    if (useFastCompress2 && dictlessTarget !== null && module._ZSTD_isError(size) !== 0) { dictlessTarget.state.configuredFastLevel = 0; }
    checkResult(size);
    if (writeBlockEnvelope && module._manabitan_write_block_envelope(buffers.destination, prefixBytes + size) !== 1) {
        throw new Error('Failed to write Zstd block integrity envelope');
    }
    return module.HEAPU8.slice(
        buffers.destination,
        buffers.destination + prefixBytes + size,
    );
}

/**
 * Gathers logical spans directly into the retained WASM input buffer before
 * compression, avoiding a full packed JavaScript slab allocation.
 * @param {number} context
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {number} contentBytes
 * @param {Uint8Array} dictionary
 * @param {number} prefixBytes
 * @param {number} [level=3]
 * @param {boolean} [writeBlockEnvelope=false]
 * @returns {Uint8Array}
 * @throws {Error} If a span is invalid or allocation or compression fails.
 */
export function compressSpansUsingDictWithPrefix(
    context,
    source,
    sourceOffsets,
    sourceLengths,
    contentBytes,
    dictionary,
    prefixBytes,
    level = 3,
    writeBlockEnvelope = false,
) {
    return finishPreparedSpanCompression(prepareSpanCompression(
        context,
        source,
        sourceOffsets,
        sourceLengths,
        contentBytes,
        dictionary,
        prefixBytes,
        level,
        writeBlockEnvelope,
    ));
}

/**
 * @param {Uint8Array} heap
 * @param {number} sourcePointer
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {number} contentBytes
 * @param {boolean} useAlignedSharedCopy
 * @throws {RangeError} If any source span is out of bounds or does not sum to contentBytes.
 */
function gatherSpansIntoHeap(heap, sourcePointer, source, sourceOffsets, sourceLengths, contentBytes, useAlignedSharedCopy) {
    let outputOffset = 0;
    for (let i = 0; i < sourceOffsets.length;) {
        const runOffset = sourceOffsets[i];
        let runLength = 0;
        let runSpanCount = 0;
        let runEnd = runOffset;
        do {
            const sourceOffset = sourceOffsets[i];
            const sourceLength = sourceLengths[i];
            if (sourceOffset > source.byteLength || sourceLength > source.byteLength - sourceOffset) {
                throw new RangeError(`Zstd source span ${i} is out of bounds`);
            }
            if (sourceLength > contentBytes - outputOffset - runLength) {
                throw new RangeError(`Zstd source span ${i} exceeds the gathered content size`);
            }
            if (runSpanCount > 0 && sourceOffset !== runEnd) {
                break;
            }
            runLength += sourceLength;
            runEnd = sourceOffset + sourceLength;
            ++runSpanCount;
            ++i;
        } while (i < sourceOffsets.length);
        const destinationOffset = sourcePointer + outputOffset;
        const prefix = useAlignedSharedCopy && runLength >= 1024 ?
            (heap.byteOffset + destinationOffset - source.byteOffset - runOffset) & 7 :
            0;
        if (prefix === 0) {
            heap.set(source.subarray(runOffset, runOffset + runLength), destinationOffset);
        } else {
            // Keep the immutable source in bounds, align the shared bulk copy,
            // then shift only private bytes. No padding or extra buffer is needed.
            heap.set(source.subarray(runOffset + prefix, runOffset + runLength), destinationOffset);
            heap.copyWithin(destinationOffset + prefix, destinationOffset, destinationOffset + runLength - prefix);
            heap.set(source.subarray(runOffset, runOffset + prefix), destinationOffset);
        }
        outputOffset += runLength;
    }
    if (outputOffset !== contentBytes) {
        throw new RangeError(`Zstd gathered ${outputOffset} bytes; expected ${contentBytes}`);
    }
}

/**
 * Gathers source spans into retained WASM memory without starting compression.
 * Once this returns, callers may safely release or reuse the source bytes.
 * @param {number} context
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {number} contentBytes
 * @param {Uint8Array} dictionary
 * @param {number} prefixBytes
 * @param {number} [level=3]
 * @param {boolean} [writeBlockEnvelope=false]
 * @returns {{context: number, buffers: ReturnType<typeof ensureContextBuffers>, sourcePointer: number, contentBytes: number, dictionary: Uint8Array, useCompressCCtx: boolean, prefixBytes: number, level: number, writeBlockEnvelope: boolean}}
 * @throws {Error} If a span is invalid or allocation fails.
 */
export function prepareSpanCompression(
    context,
    source,
    sourceOffsets,
    sourceLengths,
    contentBytes,
    dictionary,
    prefixBytes,
    level = 3,
    writeBlockEnvelope = false,
) {
    if (sourceOffsets.length !== sourceLengths.length) {
        throw new RangeError('Zstd source span offsets and lengths must have equal sizes');
    }
    if (!Number.isSafeInteger(contentBytes) || contentBytes < 0) {
        throw new RangeError('Zstd gathered content size must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(prefixBytes) || prefixBytes < 0) {
        throw new RangeError('Zstd output prefix must be a non-negative safe integer');
    }
    if (writeBlockEnvelope && prefixBytes !== TERM_CONTENT_BLOCK_ENVELOPE_BYTES) {
        throw new RangeError('Zstd block integrity envelope requires a 12-byte prefix');
    }
    const module = getModule();
    const bound = module._ZSTD_compressBound(contentBytes);
    const destinationSize = bound + prefixBytes;
    if (!Number.isSafeInteger(destinationSize)) {
        throw new RangeError('Zstd output buffer size exceeds the safe integer range');
    }
    const useAlignedSharedCopy = (
        contentBytes >= 1024 &&
        sourceOffsets.length > 0 &&
        typeof SharedArrayBuffer !== 'undefined' &&
        source.buffer instanceof SharedArrayBuffer &&
        !(module.HEAPU8.buffer instanceof SharedArrayBuffer)
    );
    const sourceSize = contentBytes + (useAlignedSharedCopy ? 7 : 0);
    if (sourceSize > 0xffffffff) {
        throw new RangeError('Zstd source allocation exceeds the WASM address range');
    }
    const useCompressCCtx = dictionary.byteLength === 0 && typeof module._ZSTD_compressCCtx === 'function';
    const buffers = ensureContextBuffers(context, sourceSize, destinationSize, 0);
    const heap = module.HEAPU8;
    // Align the first contiguous run by choosing an address within the retained
    // allocation. Later runs may require a different alignment.
    const sourcePointer = buffers.source + (
        useAlignedSharedCopy ? (source.byteOffset + sourceOffsets[0] - heap.byteOffset - buffers.source) & 7 : 0
    );
    gatherSpansIntoHeap(heap, sourcePointer, source, sourceOffsets, sourceLengths, contentBytes, useAlignedSharedCopy);
    if (prefixBytes > 0 && !writeBlockEnvelope) {
        module.HEAPU8.fill(0, buffers.destination, buffers.destination + prefixBytes);
    }
    const prepared = {context, buffers, sourcePointer, contentBytes, dictionary, useCompressCCtx, prefixBytes, level, writeBlockEnvelope};
    buffers.prepared = prepared;
    return prepared;
}

/**
 * Gathers multiple contiguous blocks of spans into retained WASM memory in one pass.
 * Once this returns, callers may safely release or reuse the source bytes.
 * @param {number} context
 * @param {Uint8Array} source
 * @param {Uint32Array} sourceOffsets
 * @param {Uint32Array} sourceLengths
 * @param {Uint32Array} blockLengths
 * @param {Uint8Array} dictionary
 * @param {number} prefixBytes
 * @param {number} [level=3]
 * @param {boolean} [writeBlockEnvelope=false]
 * @returns {{context: number, buffers: ReturnType<typeof ensureContextBuffers>, sourcePointer: number, blockLengths: Uint32Array, dictionary: Uint8Array, useCompressCCtx: boolean, prefixBytes: number, level: number, writeBlockEnvelope: boolean}}
 * @throws {Error} If a span or block length is invalid or allocation fails.
 */
export function prepareBatchSpanCompression(
    context,
    source,
    sourceOffsets,
    sourceLengths,
    blockLengths,
    dictionary,
    prefixBytes,
    level = 3,
    writeBlockEnvelope = false,
) {
    if (sourceOffsets.length !== sourceLengths.length) {
        throw new RangeError('Zstd source span offsets and lengths must have equal sizes');
    }
    if (blockLengths.length === 0) {
        throw new RangeError('Zstd batch compression requires at least one block');
    }
    if (!Number.isSafeInteger(prefixBytes) || prefixBytes < 0) {
        throw new RangeError('Zstd output prefix must be a non-negative safe integer');
    }
    if (writeBlockEnvelope && prefixBytes !== TERM_CONTENT_BLOCK_ENVELOPE_BYTES) {
        throw new RangeError('Zstd block integrity envelope requires a 12-byte prefix');
    }
    const module = getModule();
    let totalContentBytes = 0;
    let totalDestinationSize = 0;
    const copiedBlockLengths = Uint32Array.from(blockLengths);
    for (let i = 0; i < copiedBlockLengths.length; ++i) {
        const blockLength = copiedBlockLengths[i];
        totalContentBytes += blockLength;
        const blockBound = module._ZSTD_compressBound(blockLength);
        totalDestinationSize += blockBound + prefixBytes;
        if (!Number.isSafeInteger(totalContentBytes) || !Number.isSafeInteger(totalDestinationSize)) {
            throw new RangeError('Zstd batch buffer size exceeds the safe integer range');
        }
    }
    const useAlignedSharedCopy = (
        totalContentBytes >= 1024 &&
        sourceOffsets.length > 0 &&
        typeof SharedArrayBuffer !== 'undefined' &&
        source.buffer instanceof SharedArrayBuffer &&
        !(module.HEAPU8.buffer instanceof SharedArrayBuffer)
    );
    const sourceSize = totalContentBytes + (useAlignedSharedCopy ? 7 : 0);
    if (sourceSize > 0xffffffff || totalDestinationSize > 0xffffffff) {
        throw new RangeError('Zstd batch allocation exceeds the WASM address range');
    }
    const useCompressCCtx = dictionary.byteLength === 0 && typeof module._ZSTD_compressCCtx === 'function';
    const buffers = ensureContextBuffers(context, sourceSize, totalDestinationSize, 0);
    const heap = module.HEAPU8;
    const sourcePointer = buffers.source + (
        useAlignedSharedCopy ? (source.byteOffset + sourceOffsets[0] - heap.byteOffset - buffers.source) & 7 : 0
    );
    gatherSpansIntoHeap(heap, sourcePointer, source, sourceOffsets, sourceLengths, totalContentBytes, useAlignedSharedCopy);
    const prepared = {
        context,
        buffers,
        sourcePointer,
        blockLengths: copiedBlockLengths,
        dictionary,
        useCompressCCtx,
        prefixBytes,
        level,
        writeBlockEnvelope,
    };
    buffers.prepared = prepared;
    return prepared;
}

/**
 * @param {{context: number, buffers: ReturnType<typeof ensureContextBuffers>, sourcePointer: number, blockLengths: Uint32Array, dictionary: Uint8Array, useCompressCCtx: boolean, prefixBytes: number, level: number, writeBlockEnvelope: boolean}} prepared
 * @returns {{bytes: Uint8Array<ArrayBuffer>, blockCompressedLengths: Uint32Array<ArrayBuffer>}}
 * @throws {Error} If the prepared buffers are stale or compression fails.
 */
export function finishPreparedBatchSpanCompression(prepared) {
    const {context, buffers, sourcePointer, blockLengths, dictionary, useCompressCCtx, prefixBytes, level, writeBlockEnvelope} = prepared;
    const module = getModule();
    if (contextBuffers.get(context) !== buffers || buffers.prepared !== prepared) {
        throw new Error('Prepared Zstd batch span buffers are no longer active');
    }
    buffers.prepared = null;
    const dictionaryBytes = dictionary.byteLength;
    const cdict = dictionaryBytes > 0 ? getOrCreateCDict(module, dictionary, level) : 0;
    if (cdict === 0 && dictionaryBytes > 0) {
        ensureContextBuffers(context, 0, 0, dictionaryBytes);
        module.HEAPU8.set(dictionary, buffers.dictionary);
    }
    const blockCompressedLengths = new Uint32Array(blockLengths.length);
    const destinationEnd = buffers.destination + buffers.destinationCapacity;
    let sourceCursor = sourcePointer;
    let destinationCursor = buffers.destination;
    let maxBlockLength = 0;
    for (let i = 0; i < blockLengths.length; ++i) {
        if (blockLengths[i] > maxBlockLength) { maxBlockLength = blockLengths[i]; }
    }
    const dictlessTarget = cdict === 0 && useCompressCCtx ?
        resolveDictlessCompressTarget(module, context, buffers, level, maxBlockLength) :
        null;
    if (dictlessTarget === null) {
        buffers.configuredFastLevel = 0;
        buffers.primaryLevelKey = 0;
    }
    const useFastCompress2 = dictlessTarget !== null && dictlessTarget.useFastCompress2;
    for (let i = 0; i < blockLengths.length; ++i) {
        const blockLength = blockLengths[i];
        const remainingCapacity = destinationEnd - destinationCursor - prefixBytes;
        if (prefixBytes > 0 && !writeBlockEnvelope) {
            module.HEAPU8.fill(0, destinationCursor, destinationCursor + prefixBytes);
        }
        let size;
        if (cdict !== 0) {
            size = /** @type {NonNullable<typeof module._ZSTD_compress_usingCDict>} */ (module._ZSTD_compress_usingCDict)(
                context,
                destinationCursor + prefixBytes,
                remainingCapacity,
                sourceCursor,
                blockLength,
                cdict,
            );
        } else if (useFastCompress2 && dictlessTarget !== null) {
            size = /** @type {NonNullable<typeof module._ZSTD_compress2>} */ (module._ZSTD_compress2)(
                dictlessTarget.cctx,
                destinationCursor + prefixBytes,
                remainingCapacity,
                sourceCursor,
                blockLength,
            );
        } else if (useCompressCCtx && dictlessTarget !== null) {
            size = /** @type {NonNullable<typeof module._ZSTD_compressCCtx>} */ (module._ZSTD_compressCCtx)(
                dictlessTarget.cctx,
                destinationCursor + prefixBytes,
                remainingCapacity,
                sourceCursor,
                blockLength,
                level,
            );
        } else {
            size = module._ZSTD_compress_usingDict(
                context,
                destinationCursor + prefixBytes,
                remainingCapacity,
                sourceCursor,
                blockLength,
                buffers.dictionary,
                dictionaryBytes,
                level,
            );
        }
        if (useFastCompress2 && dictlessTarget !== null && module._ZSTD_isError(size) !== 0) { dictlessTarget.state.configuredFastLevel = 0; }
        checkResult(size);
        const totalBlockBytes = prefixBytes + size;
        if (writeBlockEnvelope && module._manabitan_write_block_envelope(destinationCursor, totalBlockBytes) !== 1) {
            throw new Error('Failed to write Zstd block integrity envelope');
        }
        blockCompressedLengths[i] = totalBlockBytes;
        sourceCursor += blockLength;
        destinationCursor += totalBlockBytes;
    }
    return {
        bytes: module.HEAPU8.slice(buffers.destination, destinationCursor),
        blockCompressedLengths,
    };
}

/**
 * @param {{context: number, buffers: ReturnType<typeof ensureContextBuffers>, sourcePointer: number, contentBytes: number, dictionary: Uint8Array, useCompressCCtx: boolean, prefixBytes: number, level: number, writeBlockEnvelope: boolean}} prepared
 * @returns {Uint8Array}
 * @throws {Error} If the prepared buffers are stale or compression fails.
 */
export function finishPreparedSpanCompression(prepared) {
    const {context, buffers, sourcePointer, contentBytes, dictionary, useCompressCCtx, prefixBytes, level, writeBlockEnvelope} = prepared;
    const module = getModule();
    if (contextBuffers.get(context) !== buffers || buffers.prepared !== prepared) {
        throw new Error('Prepared Zstd span buffers are no longer active');
    }
    // A failed compression or envelope write must not leave a reusable handle.
    buffers.prepared = null;
    const dictionaryBytes = dictionary.byteLength;
    const cdict = dictionaryBytes > 0 ? getOrCreateCDict(module, dictionary, level) : 0;
    if (cdict === 0 && dictionaryBytes > 0) {
        ensureContextBuffers(context, 0, 0, dictionaryBytes);
        module.HEAPU8.set(dictionary, buffers.dictionary);
    }
    const dictlessTarget = cdict === 0 && useCompressCCtx ?
        resolveDictlessCompressTarget(module, context, buffers, level, contentBytes) :
        null;
    if (dictlessTarget === null) {
        buffers.configuredFastLevel = 0;
        buffers.primaryLevelKey = 0;
    }
    const useFastCompress2 = dictlessTarget !== null && dictlessTarget.useFastCompress2;
    let size;
    if (cdict !== 0) {
        size = /** @type {NonNullable<typeof module._ZSTD_compress_usingCDict>} */ (module._ZSTD_compress_usingCDict)(
            context,
            buffers.destination + prefixBytes,
            buffers.destinationCapacity - prefixBytes,
            sourcePointer,
            contentBytes,
            cdict,
        );
    } else if (useFastCompress2 && dictlessTarget !== null) {
        size = /** @type {NonNullable<typeof module._ZSTD_compress2>} */ (module._ZSTD_compress2)(
            dictlessTarget.cctx,
            buffers.destination + prefixBytes,
            buffers.destinationCapacity - prefixBytes,
            sourcePointer,
            contentBytes,
        );
    } else if (useCompressCCtx && dictlessTarget !== null) {
        size = /** @type {NonNullable<typeof module._ZSTD_compressCCtx>} */ (module._ZSTD_compressCCtx)(
            dictlessTarget.cctx,
            buffers.destination + prefixBytes,
            buffers.destinationCapacity - prefixBytes,
            sourcePointer,
            contentBytes,
            level,
        );
    } else {
        size = module._ZSTD_compress_usingDict(
            context,
            buffers.destination + prefixBytes,
            buffers.destinationCapacity - prefixBytes,
            sourcePointer,
            contentBytes,
            buffers.dictionary,
            dictionaryBytes,
            level,
        );
    }
    if (useFastCompress2 && dictlessTarget !== null && module._ZSTD_isError(size) !== 0) { dictlessTarget.state.configuredFastLevel = 0; }
    checkResult(size);
    if (writeBlockEnvelope && module._manabitan_write_block_envelope(buffers.destination, prefixBytes + size) !== 1) {
        throw new Error('Failed to write Zstd block integrity envelope');
    }
    return module.HEAPU8.slice(
        buffers.destination,
        buffers.destination + prefixBytes + size,
    );
}

/**
 * @param {Uint8Array} content
 * @param {{defaultHeapSize?: number, maxOutputSize?: number}} [options]
 * @returns {Uint8Array}
 */
export function decompress(content, options = {}) {
    return decompressUsingContext(
        0,
        content,
        null,
        options.defaultHeapSize ?? 1024 * 1024,
        options.maxOutputSize ?? null,
        false,
    );
}

/**
 * @param {number} context
 * @param {Uint8Array} content
 * @param {Uint8Array|null} dictionary A null dictionary reuses the context for ordinary frames.
 * @param {{defaultHeapSize?: number, maxOutputSize?: number, verifyEnvelope?: boolean}} [options]
 * @returns {Uint8Array}
 */
export function decompressUsingDict(context, content, dictionary, options = {}) {
    return decompressUsingContext(
        context,
        content,
        dictionary,
        options.defaultHeapSize ?? 1024 * 1024,
        options.maxOutputSize ?? null,
        options.verifyEnvelope === true,
    );
}

/**
 * Unpacks an RFC 8878 single-segment raw-block-only Zstd frame directly in JS
 * when it has no dictionary ID and no content checksum. Returns `null` on any
 * non-matching header, block type, size mismatch, or output-limit violation so
 * the caller falls back to libzstd with identical error semantics.
 * @param {Uint8Array} content
 * @param {number} frameOffset
 * @param {number} frameLength
 * @param {number|null} maxOutputSize
 * @returns {Uint8Array|null}
 */
function tryUnpackSingleSegmentRawZstdFrame(content, frameOffset, frameLength, maxOutputSize) {
    if (frameLength < 12) { return null; }
    if (
        content[frameOffset] !== 0x28 ||
        content[frameOffset + 1] !== 0xb5 ||
        content[frameOffset + 2] !== 0x2f ||
        content[frameOffset + 3] !== 0xfd ||
        content[frameOffset + 4] !== 0xa0
    ) {
        return null;
    }
    const fcs = (
        content[frameOffset + 5] |
        (content[frameOffset + 6] << 8) |
        (content[frameOffset + 7] << 16) |
        (content[frameOffset + 8] << 24)
    ) >>> 0;
    if (maxOutputSize !== null && fcs > maxOutputSize) {
        return null;
    }
    const end = frameOffset + frameLength;
    let pos = frameOffset + 9;
    let totalRaw = 0;
    let lastBlock = 0;
    while (pos < end) {
        if (pos + 3 > end) { return null; }
        const hdr = content[pos] | (content[pos + 1] << 8) | (content[pos + 2] << 16);
        lastBlock = hdr & 1;
        const blockType = (hdr >>> 1) & 3;
        const blockSize = hdr >>> 3;
        if (blockType !== 0 || blockSize > 131072 || pos + 3 + blockSize > end) {
            return null;
        }
        pos += 3 + blockSize;
        totalRaw += blockSize;
        if (lastBlock === 1) { break; }
    }
    if (lastBlock !== 1 || pos !== end || totalRaw !== fcs) {
        return null;
    }
    const output = new Uint8Array(fcs);
    pos = frameOffset + 9;
    let dst = 0;
    while (pos < end) {
        const hdr = content[pos] | (content[pos + 1] << 8) | (content[pos + 2] << 16);
        lastBlock = hdr & 1;
        const blockSize = hdr >>> 3;
        output.set(content.subarray(pos + 3, pos + 3 + blockSize), dst);
        pos += 3 + blockSize;
        dst += blockSize;
        if (lastBlock === 1) { break; }
    }
    return output;
}

/**
 * @param {number} context
 * @param {Uint8Array} content
 * @param {Uint8Array|null} dictionary
 * @param {number} defaultHeapSize
 * @param {number|null} maxOutputSize
 * @param {boolean} verifyEnvelope
 * @returns {Uint8Array}
 * @throws {Error} If the frame is invalid or allocation or decompression fails.
 */
function decompressUsingContext(context, content, dictionary, defaultHeapSize, maxOutputSize, verifyEnvelope) {
    const module = getModule();
    if (verifyEnvelope && typeof module._manabitan_verify_block_envelope !== 'function') {
        throw new Error('Native Zstd block envelope verification is unavailable');
    }
    if (
        !verifyEnvelope &&
        maxOutputSize !== null &&
        (!Number.isSafeInteger(maxOutputSize) || maxOutputSize <= 0)
    ) {
        throw new RangeError(`Invalid Zstd output limit: ${String(maxOutputSize)}`);
    }
    if (!verifyEnvelope) {
        const rawUnpacked = tryUnpackSingleSegmentRawZstdFrame(content, 0, content.byteLength, maxOutputSize);
        if (rawUnpacked !== null) {
            return rawUnpacked;
        }
    }
    const useRetainedBuffers = (
        context !== 0 &&
        typeof module._ZSTD_decompress_usingDDict === 'function' &&
        content.byteLength <= MAX_RETAINED_DECODE_BUFFER_BYTES
    );
    let source = 0;
    let ownsSource = false;
    let buffers = null;
    if (useRetainedBuffers) {
        buffers = ensureContextBuffers(context, Math.max(content.byteLength, 512 * 1024), 0, 0);
        source = buffers.source;
    } else {
        source = module._malloc(content.byteLength);
        if (source === 0) { throw new Error('Failed to allocate Zstd input buffer'); }
        ownsSource = true;
    }
    try {
        module.HEAPU8.set(content, source);
        let frameSource = source;
        let frameLength = content.byteLength;
        if (verifyEnvelope) {
            let hashesPointer = 0;
            let ownsHashes = false;
            if (buffers !== null) {
                if (buffers.envelopeHashes === 0) {
                    buffers.envelopeHashes = module._malloc(16);
                }
                hashesPointer = buffers.envelopeHashes;
            } else {
                hashesPointer = module._malloc(16);
                ownsHashes = hashesPointer !== 0;
            }
            try {
                const status = /** @type {NonNullable<typeof module._manabitan_verify_block_envelope>} */ (
                    module._manabitan_verify_block_envelope
                )(source, content.byteLength, hashesPointer);
                if (status !== 1) {
                    const error = new Error(
                        status === 0 ?
                            'Term content block checksum does not match its stored payload' :
                            'Term content block checksum envelope is invalid',
                    );
                    Reflect.set(error, 'envelopeError', status === 0 ? 'checksum-mismatch' : 'invalid');
                    if (status === 0 && hashesPointer !== 0) {
                        const view = new DataView(module.HEAPU8.buffer, module.HEAPU8.byteOffset + hashesPointer, 16);
                        Reflect.set(error, 'expectedHash1', view.getUint32(0, true));
                        Reflect.set(error, 'expectedHash2', view.getUint32(4, true));
                        Reflect.set(error, 'actualHash1', view.getUint32(8, true));
                        Reflect.set(error, 'actualHash2', view.getUint32(12, true));
                    }
                    throw error;
                }
            } finally {
                if (ownsHashes) { module._free(hashesPointer); }
            }
            frameSource = source + TERM_CONTENT_BLOCK_ENVELOPE_BYTES;
            frameLength = content.byteLength - TERM_CONTENT_BLOCK_ENVELOPE_BYTES;
        }
        if (
            maxOutputSize !== null &&
            (
                !Number.isSafeInteger(maxOutputSize) ||
                maxOutputSize <= 0
            )
        ) {
            throw new RangeError(`Invalid Zstd output limit: ${String(maxOutputSize)}`);
        }
        if (verifyEnvelope) {
            const rawUnpacked = tryUnpackSingleSegmentRawZstdFrame(
                content,
                TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
                content.byteLength - TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
                maxOutputSize,
            );
            if (rawUnpacked !== null) {
                return rawUnpacked;
            }
        }
        const frameSizeValue = /** @type {bigint|number} */ (module._ZSTD_getFrameContentSize(frameSource, frameLength));
        if (frameSizeValue === -2n || frameSizeValue === -2) {
            throw new Error(`Invalid Zstd frame content size: ${frameSizeValue}`);
        }
        const isUnknownSize = frameSizeValue === -1n || frameSizeValue === -1;
        if (!isUnknownSize && (typeof frameSizeValue === 'bigint' ? frameSizeValue < 0n : frameSizeValue < 0)) {
            if (maxOutputSize !== null) {
                throw new RangeError(
                    `Zstd frame output size exceeds configured output limit ${maxOutputSize}`,
                );
            }
            throw new Error(`Invalid Zstd frame content size: ${frameSizeValue}`);
        }
        let outputSize;
        if (isUnknownSize) {
            if (!Number.isSafeInteger(defaultHeapSize) || defaultHeapSize <= 0) {
                throw new Error(`Invalid Zstd frame content size: ${frameSizeValue}`);
            }
            outputSize = maxOutputSize !== null ? Math.min(defaultHeapSize, maxOutputSize) : defaultHeapSize;
        } else {
            outputSize = typeof frameSizeValue === 'bigint' ? Number(frameSizeValue) : frameSizeValue;
            if (!Number.isSafeInteger(outputSize) || outputSize < 0) {
                throw new Error(`Invalid Zstd frame content size: ${frameSizeValue}`);
            }
        }
        if (maxOutputSize !== null && outputSize > maxOutputSize) {
            throw new RangeError(
                `Zstd frame output size ${outputSize} exceeds configured output limit ${maxOutputSize}`,
            );
        }
        const allocSize = outputSize === 0 ? 1 : outputSize;
        let destination = 0;
        let ownsDestination = false;
        if (buffers !== null && allocSize <= MAX_RETAINED_DECODE_BUFFER_BYTES) {
            if (buffers.destinationCapacity < allocSize) {
                if (buffers.destination !== 0) { module._free(buffers.destination); }
                buffers.destination = 0;
                buffers.destinationCapacity = 0;
                buffers.destination = module._malloc(allocSize);
                if (buffers.destination === 0) { throw new Error('Failed to allocate Zstd destination buffer'); }
                buffers.destinationCapacity = allocSize;
            }
            destination = buffers.destination;
        } else {
            destination = module._malloc(allocSize);
            if (destination === 0) { throw new Error('Failed to allocate Zstd destination buffer'); }
            ownsDestination = true;
        }
        const frameByteOffset = verifyEnvelope ? TERM_CONTENT_BLOCK_ENVELOPE_BYTES : 0;
        const effectiveDictionary = (
            dictionary !== null &&
            isFormattedZstdDictionary(dictionary) &&
            isDictlessZstdFrame(content, frameByteOffset, frameLength)
        ) ?
            null :
            dictionary;
        let dictionaryPointer = 0;
        try {
            const ddict = context !== 0 ? getOrCreateDDict(module, effectiveDictionary) : 0;
            let size;
            if (ddict !== 0) {
                size = /** @type {NonNullable<typeof module._ZSTD_decompress_usingDDict>} */ (
                    module._ZSTD_decompress_usingDDict
                )(context, destination, outputSize, frameSource, frameLength, ddict);
            } else if (effectiveDictionary === null && context !== 0 && typeof module._ZSTD_decompressDCtx === 'function') {
                size = module._ZSTD_decompressDCtx(context, destination, outputSize, frameSource, frameLength);
            } else if (effectiveDictionary === null && context === 0) {
                size = module._ZSTD_decompress(destination, outputSize, frameSource, frameLength);
            } else {
                dictionaryPointer = effectiveDictionary === null ? 0 : module._malloc(effectiveDictionary.byteLength);
                if (effectiveDictionary !== null && dictionaryPointer === 0) {
                    throw new Error('Failed to allocate Zstd dictionary buffer');
                }
                if (effectiveDictionary !== null) { module.HEAPU8.set(effectiveDictionary, dictionaryPointer); }
                size = module._ZSTD_decompress_usingDict(
                    context,
                    destination,
                    outputSize,
                    frameSource,
                    frameLength,
                    dictionaryPointer,
                    effectiveDictionary === null ? 0 : effectiveDictionary.byteLength,
                );
            }
            checkResult(size);
            return module.HEAPU8.slice(destination, destination + size);
        } finally {
            if (dictionaryPointer !== 0) { module._free(dictionaryPointer); }
            if (ownsDestination) { module._free(destination); }
        }
    } finally {
        if (ownsSource) { module._free(source); }
    }
}
