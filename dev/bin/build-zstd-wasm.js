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

import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const ZSTD_REPOSITORY = 'https://github.com/facebook/zstd.git';
const ZSTD_COMMIT = '82d322c4973d9e2968d94047a40892bc6d9a9bdf';
const EXPORTED_FUNCTIONS = [
    '_ZSTD_isError',
    '_ZSTD_compressBound',
    '_ZSTD_createCCtx',
    '_ZSTD_freeCCtx',
    '_ZSTD_CCtx_reset',
    '_ZSTD_CCtx_setParameter',
    '_ZSTD_compress2',
    '_ZSTD_createCDict',
    '_ZSTD_freeCDict',
    '_ZSTD_compress_usingDict',
    '_ZSTD_compress_usingCDict',
    '_ZSTD_compressCCtx',
    '_ZSTD_compress',
    '_ZSTD_createDCtx',
    '_ZSTD_freeDCtx',
    '_ZSTD_createDDict',
    '_ZSTD_freeDDict',
    '_ZSTD_getFrameContentSize',
    '_ZSTD_decompress_usingDict',
    '_ZSTD_decompress_usingDDict',
    '_ZSTD_decompressDCtx',
    '_ZSTD_decompress',
    '_manabitan_write_block_envelope',
    '_manabitan_verify_block_envelope',
    '_malloc',
    '_free',
];

const dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(dirname, '../..');
const outputJs = path.join(projectRoot, 'dev/lib/zstd-simd-module.js');
const outputWasm = path.join(projectRoot, 'dev/data/zstd-simd.wasm');
const {values: {write, keepTemp}} = parseArgs({
    options: {
        write: {type: 'boolean', default: false},
        keepTemp: {type: 'boolean', default: false},
    },
});

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'manabitan-zstd-wasm-'));
const sourceRoot = path.join(tempRoot, 'zstd');
const generatedJs = path.join(tempRoot, 'zstd-simd-module.js');
const generatedWasm = path.join(tempRoot, 'zstd-simd-module.wasm');
const blockEnvelopeSource = path.join(projectRoot, 'dev/data/zstd-block-envelope.c');

try {
    run('git', ['init', '--quiet', sourceRoot]);
    run('git', ['-C', sourceRoot, 'remote', 'add', 'origin', ZSTD_REPOSITORY]);
    run('git', ['-C', sourceRoot, 'fetch', '--quiet', '--depth=1', 'origin', ZSTD_COMMIT]);
    run('git', ['-C', sourceRoot, 'checkout', '--quiet', 'FETCH_HEAD']);

    const singleFileRoot = path.join(sourceRoot, 'build/single_file_libs');
    run('./create_single_file_library.sh', [], {cwd: singleFileRoot});
    const zstdSourcePath = path.join(singleFileRoot, 'zstd.c');
    patchZstdSourceForWasmSimd(zstdSourcePath);
    run('emcc', [
        zstdSourcePath,
        blockEnvelopeSource,
        '-O3',
        '-flto',
        '-Werror=shift-count-overflow',
        '-msimd128',
        '-mbulk-memory',
        '-msign-ext',
        '-mnontrapping-fptoint',
        '-DZSTD_LEGACY_SUPPORT=0',
        '-DZSTD_EXCLUDE_BTOPT_BLOCK_COMPRESSOR',
        '-DZSTD_EXCLUDE_BTULTRA_BLOCK_COMPRESSOR',
        '-o',
        generatedJs,
        '-s',
        `EXPORTED_FUNCTIONS=${JSON.stringify(EXPORTED_FUNCTIONS)}`,
        '-s',
        'EXPORTED_RUNTIME_METHODS=["HEAPU8"]',
        '-s',
        'FILESYSTEM=0',
        '-s',
        'ALLOW_MEMORY_GROWTH=1',
        '-s',
        'MODULARIZE=1',
        '-s',
        'EXPORT_ES6=1',
        '-s',
        'EXPORT_NAME=createZstdModule',
        '-s',
        'ENVIRONMENT=web,worker',
    ]);

    if (write) {
        fs.copyFileSync(generatedJs, outputJs);
        fs.copyFileSync(generatedWasm, outputWasm);
        process.stdout.write(`Updated Zstd WASM assets (${digest(generatedWasm)}).\n`);
    } else {
        verifyEqual(generatedJs, outputJs);
        verifyEqual(generatedWasm, outputWasm);
        process.stdout.write(`Zstd WASM assets are reproducible (${digest(generatedWasm)}).\n`);
    }
} finally {
    if (keepTemp) {
        process.stdout.write(`Kept build directory: ${tempRoot}\n`);
    } else {
        moveToTrash(tempRoot);
    }
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd?: string}} [options]
 * @throws {Error} When the command cannot be run or exits unsuccessfully.
 */
function run(command, args, options = {}) {
    const result = spawnSync(command, args, {
        cwd: options.cwd,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status === 0) { return; }
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
        .trim()
        .split(/\r?\n/)
        .slice(-30)
        .join('\n');
    throw new Error(`${command} failed with status ${String(result.status)}${output.length > 0 ? `:\n${output}` : ''}`);
}

/**
 * @param {string} generated
 * @param {string} expected
 * @throws {Error} When the generated and checked-in files differ.
 */
function verifyEqual(generated, expected) {
    if (!fs.existsSync(expected) || !fs.readFileSync(generated).equals(fs.readFileSync(expected))) {
        throw new Error(
            `Generated ${path.basename(expected)} does not match the checked-in asset ` +
            `(generated=${digest(generated)}, checked-in=${fs.existsSync(expected) ? digest(expected) : 'missing'}). ` +
            'Run this command with --write only after reviewing the toolchain or source change.',
        );
    }
}

/**
 * @param {string} fileName
 * @returns {string}
 */
function digest(fileName) {
    return crypto.createHash('sha256').update(fs.readFileSync(fileName)).digest('hex');
}

/** @param {string} directory */
function moveToTrash(directory) {
    const trashRoot = path.join(os.homedir(), '.Trash');
    const destination = path.join(trashRoot, `${path.basename(directory)}-${Date.now().toString(36)}`);
    try {
        fs.renameSync(directory, destination);
    } catch (error) {
        process.stderr.write(`Unable to move temporary build directory to Trash; kept ${directory}: ${String(error)}\n`);
    }
}

/**
 * Deterministically patches the amalgamated Zstd source to enable native
 * WASM SIMD128 row-based matchfinder tag scanning, 64-bit
 * match-length counting, and 64-bit bitstream / Huffman coders on wasm32
 * without altering frame format or global 32-bit pointer-size macros.
 * @param {string} filePath
 * @throws {Error} When any expected upstream anchor is missing or ambiguous.
 */
function patchZstdSourceForWasmSimd(filePath) {
    let source = fs.readFileSync(filePath, 'utf8');
    const replaceOnce = (/** @type {string} */ target, /** @type {string} */ replacement, /** @type {string} */ label) => {
        const index = source.indexOf(target);
        if (index === -1) {
            throw new Error(`Zstd WASM patch anchor not found: ${label}`);
        }
        if (source.includes(target, index + target.length)) {
            throw new Error(`Zstd WASM patch anchor matched multiple times: ${label}`);
        }
        source = `${source.slice(0, index)}${replacement}${source.slice(index + target.length)}`;
    };

    source = `#if defined(__wasm_simd128__)\n#include <wasm_simd128.h>\n#endif\n${source}`;

    // 1. bitstream.h: upgrade BitContainerType to U64 on wasm32.
    replaceOnce(
        '#define STREAM_ACCUMULATOR_MIN    ((U32)(MEM_32bits() ? STREAM_ACCUMULATOR_MIN_32 : STREAM_ACCUMULATOR_MIN_64))',
        '#if defined(__wasm__)\n#define STREAM_ACCUMULATOR_MIN    STREAM_ACCUMULATOR_MIN_64\n#else\n#define STREAM_ACCUMULATOR_MIN    ((U32)(MEM_32bits() ? STREAM_ACCUMULATOR_MIN_32 : STREAM_ACCUMULATOR_MIN_64))\n#endif',
        'STREAM_ACCUMULATOR_MIN',
    );
    replaceOnce(
        'typedef size_t BitContainerType;',
        '#if defined(__wasm__)\ntypedef U64 BitContainerType;\n#else\ntypedef size_t BitContainerType;\n#endif',
        'BitContainerType',
    );
    replaceOnce(
        'MEM_STATIC size_t BIT_readBitsFast(BIT_DStream_t* bitD, unsigned nbBits);',
        'MEM_STATIC BitContainerType BIT_readBitsFast(BIT_DStream_t* bitD, unsigned nbBits);',
        'BIT_readBitsFast_proto',
    );
    replaceOnce(
        '    assert(bitC->ptr <= bitC->endPtr);\n    MEM_writeLEST(bitC->ptr, bitC->bitContainer);\n    bitC->ptr += nbBytes;\n    bitC->bitPos &= 7;\n    bitC->bitContainer >>= nbBytes*8;',
        '    assert(bitC->ptr <= bitC->endPtr);\n#if defined(__wasm__)\n    MEM_writeLE64(bitC->ptr, bitC->bitContainer);\n#else\n    MEM_writeLEST(bitC->ptr, bitC->bitContainer);\n#endif\n    bitC->ptr += nbBytes;\n    bitC->bitPos &= 7;\n    bitC->bitContainer >>= nbBytes*8;',
        'BIT_flushBitsFast',
    );
    replaceOnce(
        '    assert(bitC->ptr <= bitC->endPtr);\n    MEM_writeLEST(bitC->ptr, bitC->bitContainer);\n    bitC->ptr += nbBytes;\n    if (bitC->ptr > bitC->endPtr) bitC->ptr = bitC->endPtr;',
        '    assert(bitC->ptr <= bitC->endPtr);\n#if defined(__wasm__)\n    MEM_writeLE64(bitC->ptr, bitC->bitContainer);\n#else\n    MEM_writeLEST(bitC->ptr, bitC->bitContainer);\n#endif\n    bitC->ptr += nbBytes;\n    if (bitC->ptr > bitC->endPtr) bitC->ptr = bitC->endPtr;',
        'BIT_flushBits',
    );
    replaceOnce(
        '        bitD->ptr   = (const char*)srcBuffer + srcSize - sizeof(bitD->bitContainer);\n        bitD->bitContainer = MEM_readLEST(bitD->ptr);',
        '        bitD->ptr   = (const char*)srcBuffer + srcSize - sizeof(bitD->bitContainer);\n#if defined(__wasm__)\n        bitD->bitContainer = MEM_readLE64(bitD->ptr);\n#else\n        bitD->bitContainer = MEM_readLEST(bitD->ptr);\n#endif',
        'BIT_initDStream',
    );
    replaceOnce(
        '    bitD->bitsConsumed &= 7;\n    bitD->bitContainer = MEM_readLEST(bitD->ptr);\n    return BIT_DStream_unfinished;',
        '    bitD->bitsConsumed &= 7;\n#if defined(__wasm__)\n    bitD->bitContainer = MEM_readLE64(bitD->ptr);\n#else\n    bitD->bitContainer = MEM_readLEST(bitD->ptr);\n#endif\n    return BIT_DStream_unfinished;',
        'BIT_reloadDStream_internal',
    );
    replaceOnce(
        '        bitD->bitsConsumed -= nbBytes*8;\n        bitD->bitContainer = MEM_readLEST(bitD->ptr);',
        '        bitD->bitsConsumed -= nbBytes*8;\n#if defined(__wasm__)\n        bitD->bitContainer = MEM_readLE64(bitD->ptr);\n#else\n        bitD->bitContainer = MEM_readLEST(bitD->ptr);\n#endif',
        'BIT_reloadDStream',
    );

    // 2. fse.h: keep FSE_BLOCKBOUND sized for BitContainerType.
    replaceOnce(
        '#define FSE_BLOCKBOUND(size) ((size) + ((size)>>7) + 4 /* fse states */ + sizeof(size_t) /* bitContainer */)',
        '#define FSE_BLOCKBOUND(size) ((size) + ((size)>>7) + 4 /* fse states */ + sizeof(BitContainerType) /* bitContainer */)',
        'FSE_BLOCKBOUND',
    );

    // 3. zstd_compress_sequences.c: use BitContainerType width for flush guards.
    replaceOnce(
        '    BIT_addBits(&blockStream, sequences[nbSeq-1].litLength, LL_bits[llCodeTable[nbSeq-1]]);\n    if (MEM_32bits()) BIT_flushBits(&blockStream);\n    BIT_addBits(&blockStream, sequences[nbSeq-1].mlBase, ML_bits[mlCodeTable[nbSeq-1]]);\n    if (MEM_32bits()) BIT_flushBits(&blockStream);',
        '    BIT_addBits(&blockStream, sequences[nbSeq-1].litLength, LL_bits[llCodeTable[nbSeq-1]]);\n    if (sizeof(BitContainerType) == 4) BIT_flushBits(&blockStream);\n    BIT_addBits(&blockStream, sequences[nbSeq-1].mlBase, ML_bits[mlCodeTable[nbSeq-1]]);\n    if (sizeof(BitContainerType) == 4) BIT_flushBits(&blockStream);',
        'ZSTD_encodeSequences_body_init',
    );
    replaceOnce(
        '            FSE_encodeSymbol(&blockStream, &stateMatchLength, mlCode);      /* 24 */  /* 24 */\n' +
        '            if (MEM_32bits()) BIT_flushBits(&blockStream);                  /* (7)*/\n' +
        '            FSE_encodeSymbol(&blockStream, &stateLitLength, llCode);        /* 16 */  /* 33 */\n' +
        '            if (MEM_32bits() || (ofBits+mlBits+llBits >= 64-7-(LLFSELog+MLFSELog+OffFSELog)))\n' +
        '                BIT_flushBits(&blockStream);                                /* (7)*/\n' +
        '            BIT_addBits(&blockStream, sequences[n].litLength, llBits);\n' +
        '            if (MEM_32bits() && ((llBits+mlBits)>24)) BIT_flushBits(&blockStream);\n' +
        '            BIT_addBits(&blockStream, sequences[n].mlBase, mlBits);\n' +
        '            if (MEM_32bits() || (ofBits+mlBits+llBits > 56)) BIT_flushBits(&blockStream);',
        '            FSE_encodeSymbol(&blockStream, &stateMatchLength, mlCode);      /* 24 */  /* 24 */\n' +
        '            if (sizeof(BitContainerType) == 4) BIT_flushBits(&blockStream); /* (7)*/\n' +
        '            FSE_encodeSymbol(&blockStream, &stateLitLength, llCode);        /* 16 */  /* 33 */\n' +
        '            if ((sizeof(BitContainerType) == 4) || (ofBits+mlBits+llBits >= 64-7-(LLFSELog+MLFSELog+OffFSELog)))\n' +
        '                BIT_flushBits(&blockStream);                                /* (7)*/\n' +
        '            BIT_addBits(&blockStream, sequences[n].litLength, llBits);\n' +
        '            if ((sizeof(BitContainerType) == 4) && ((llBits+mlBits)>24)) BIT_flushBits(&blockStream);\n' +
        '            BIT_addBits(&blockStream, sequences[n].mlBase, mlBits);\n' +
        '            if ((sizeof(BitContainerType) == 4) || (ofBits+mlBits+llBits > 56)) BIT_flushBits(&blockStream);',
        'ZSTD_encodeSequences_body_loop',
    );

    // 4. zstd_decompress_block.c: offset decoding depends on the accumulator,
    // not the pointer width. Keep the pointer overflow checks in ZSTD_execSequence*.
    // A wasm32 size_t cannot represent 1 << (57 + 1), even in a dead branch.
    replaceOnce(
        'static size_t ZSTD_maxShortOffset(void)\n{\n    if (MEM_64bits()) {',
        'static size_t ZSTD_maxShortOffset(void)\n{\n    if (sizeof(BitContainerType) == 8) {',
        'ZSTD_maxShortOffset_width',
    );
    replaceOnce(
        'size_t const maxOffbase = ((size_t)1 << (STREAM_ACCUMULATOR_MIN + 1)) - 1;',
        'size_t const maxOffbase = ((size_t)1 << (STREAM_ACCUMULATOR_MIN_32 + 1)) - 1;',
        'ZSTD_maxShortOffset_narrow',
    );
    replaceOnce(
        'assert(ZSTD_highbit32((U32)maxOffbase) == STREAM_ACCUMULATOR_MIN);',
        'assert(ZSTD_highbit32((U32)maxOffbase) == STREAM_ACCUMULATOR_MIN_32);',
        'ZSTD_maxShortOffset_assert',
    );
    replaceOnce(
        '                if (MEM_32bits() && longOffsets && (ofBits >= STREAM_ACCUMULATOR_MIN_32)) {\n' +
        '                    /* Always read extra bits, this keeps the logic simple,\n' +
        '                     * avoids branches, and avoids accidentally reading 0 bits.\n' +
        '                     */\n' +
        '                    U32 const extraBits = LONG_OFFSETS_MAX_EXTRA_BITS_32;\n' +
        '                    offset = ofBase + (BIT_readBitsFast(&seqState->DStream, ofBits - extraBits) << extraBits);\n' +
        '                    BIT_reloadDStream(&seqState->DStream);\n' +
        '                    offset += BIT_readBitsFast(&seqState->DStream, extraBits);\n' +
        '                } else {\n' +
        '                    offset = ofBase + BIT_readBitsFast(&seqState->DStream, ofBits/*>0*/);   /* <=  (ZSTD_WINDOWLOG_MAX-1) bits */\n' +
        '                    if (MEM_32bits()) BIT_reloadDStream(&seqState->DStream);\n' +
        '                }',
        '                if ((sizeof(BitContainerType) == 4) && longOffsets && (ofBits >= STREAM_ACCUMULATOR_MIN_32)) {\n' +
        '                    /* Always read extra bits, this keeps the logic simple,\n' +
        '                     * avoids branches, and avoids accidentally reading 0 bits.\n' +
        '                     */\n' +
        '                    U32 const extraBits = LONG_OFFSETS_MAX_EXTRA_BITS_32;\n' +
        '                    offset = ofBase + (BIT_readBitsFast(&seqState->DStream, ofBits - extraBits) << extraBits);\n' +
        '                    BIT_reloadDStream(&seqState->DStream);\n' +
        '                    offset += BIT_readBitsFast(&seqState->DStream, extraBits);\n' +
        '                } else {\n' +
        '                    offset = ofBase + BIT_readBitsFast(&seqState->DStream, ofBits/*>0*/);   /* <=  (ZSTD_WINDOWLOG_MAX-1) bits */\n' +
        '                    if (sizeof(BitContainerType) == 4) BIT_reloadDStream(&seqState->DStream);\n' +
        '                }',
        'ZSTD_decodeSequence_offset',
    );
    replaceOnce(
        '        if (MEM_32bits() && (mlBits+llBits >= STREAM_ACCUMULATOR_MIN_32-LONG_OFFSETS_MAX_EXTRA_BITS_32))\n' +
        '            BIT_reloadDStream(&seqState->DStream);\n' +
        '        if (MEM_64bits() && UNLIKELY(totalBits >= STREAM_ACCUMULATOR_MIN_64-(LLFSELog+MLFSELog+OffFSELog)))\n' +
        '            BIT_reloadDStream(&seqState->DStream);\n' +
        '        /* Ensure there are enough bits to read the rest of data in 64-bit mode. */\n' +
        '        ZSTD_STATIC_ASSERT(16+LLFSELog+MLFSELog+OffFSELog < STREAM_ACCUMULATOR_MIN_64);\n' +
        '\n' +
        '        if (llBits > 0)\n' +
        '            seq.litLength += BIT_readBitsFast(&seqState->DStream, llBits/*>0*/);\n' +
        '\n' +
        '        if (MEM_32bits())\n' +
        '            BIT_reloadDStream(&seqState->DStream);',
        '        if ((sizeof(BitContainerType) == 4) && (mlBits+llBits >= STREAM_ACCUMULATOR_MIN_32-LONG_OFFSETS_MAX_EXTRA_BITS_32))\n' +
        '            BIT_reloadDStream(&seqState->DStream);\n' +
        '        if ((sizeof(BitContainerType) == 8) && UNLIKELY(totalBits >= STREAM_ACCUMULATOR_MIN_64-(LLFSELog+MLFSELog+OffFSELog)))\n' +
        '            BIT_reloadDStream(&seqState->DStream);\n' +
        '        /* Ensure there are enough bits to read the rest of data in 64-bit mode. */\n' +
        '        ZSTD_STATIC_ASSERT(16+LLFSELog+MLFSELog+OffFSELog < STREAM_ACCUMULATOR_MIN_64);\n' +
        '\n' +
        '        if (llBits > 0)\n' +
        '            seq.litLength += BIT_readBitsFast(&seqState->DStream, llBits/*>0*/);\n' +
        '\n' +
        '        if (sizeof(BitContainerType) == 4)\n' +
        '            BIT_reloadDStream(&seqState->DStream);',
        'ZSTD_decodeSequence_ll_ml',
    );
    replaceOnce(
        '            ZSTD_updateFseStateWithDInfo(&seqState->stateML, &seqState->DStream, mlNext, mlnbBits);    /* <=  9 bits */\n' +
        '            if (MEM_32bits()) BIT_reloadDStream(&seqState->DStream);    /* <= 18 bits */\n' +
        '            ZSTD_updateFseStateWithDInfo(&seqState->stateOffb, &seqState->DStream, ofNext, ofnbBits);  /* <=  8 bits */',
        '            ZSTD_updateFseStateWithDInfo(&seqState->stateML, &seqState->DStream, mlNext, mlnbBits);    /* <=  9 bits */\n' +
        '            if (sizeof(BitContainerType) == 4) BIT_reloadDStream(&seqState->DStream);    /* <= 18 bits */\n' +
        '            ZSTD_updateFseStateWithDInfo(&seqState->stateOffb, &seqState->DStream, ofNext, ofnbBits);  /* <=  8 bits */',
        'ZSTD_decodeSequence_fse',
    );

    // 5. huf.h + huf_compress.c: 64-bit HUF_CStream_t and 64-bit HUF_CElt on wasm32
    // so HUF_addBits uses pre-shifted codewords directly with kFast = 1.
    replaceOnce(
        'typedef size_t HUF_CElt;   /* consider it an incomplete type */',
        '#if defined(__wasm__)\ntypedef U64 HUF_CElt;   /* consider it an incomplete type */\n#else\ntypedef size_t HUF_CElt;   /* consider it an incomplete type */\n#endif',
        'HUF_CElt',
    );
    replaceOnce(
        '#define HUF_CTABLE_SIZE(maxSymbolValue)       (HUF_CTABLE_SIZE_ST(maxSymbolValue) * sizeof(size_t))',
        '#define HUF_CTABLE_SIZE(maxSymbolValue)       (HUF_CTABLE_SIZE_ST(maxSymbolValue) * sizeof(HUF_CElt))',
        'HUF_CTABLE_SIZE',
    );
    replaceOnce(
        'typedef struct {\n    BYTE tableLog;\n    BYTE maxSymbolValue;\n    BYTE unused[sizeof(size_t) - 2];\n} HUF_CTableHeader;',
        'typedef struct {\n    BYTE tableLog;\n    BYTE maxSymbolValue;\n    BYTE unused[sizeof(HUF_CElt) - 2];\n} HUF_CTableHeader;',
        'HUF_CTableHeader',
    );
    replaceOnce(
        'static size_t HUF_getNbBits(HUF_CElt elt)\n{\n    return elt & 0xFF;\n}\n\nstatic size_t HUF_getNbBitsFast(HUF_CElt elt)\n{\n    return elt;\n}\n\nstatic size_t HUF_getValue(HUF_CElt elt)\n{\n    return elt & ~(size_t)0xFF;\n}\n\nstatic size_t HUF_getValueFast(HUF_CElt elt)\n{\n    return elt;\n}\n\nstatic void HUF_setNbBits(HUF_CElt* elt, size_t nbBits)\n{\n    assert(nbBits <= HUF_TABLELOG_ABSOLUTEMAX);\n    *elt = nbBits;\n}\n\nstatic void HUF_setValue(HUF_CElt* elt, size_t value)\n{\n    size_t const nbBits = HUF_getNbBits(*elt);\n    if (nbBits > 0) {\n        assert((value >> nbBits) == 0);\n        *elt |= value << (sizeof(HUF_CElt) * 8 - nbBits);\n    }\n}',
        'static size_t HUF_getNbBits(HUF_CElt elt)\n{\n    return (size_t)(elt & 0xFF);\n}\n\nstatic size_t HUF_getNbBitsFast(HUF_CElt elt)\n{\n    return (size_t)elt;\n}\n\nstatic HUF_CElt HUF_getValue(HUF_CElt elt)\n{\n    return elt & ~(HUF_CElt)0xFF;\n}\n\nstatic HUF_CElt HUF_getValueFast(HUF_CElt elt)\n{\n    return elt;\n}\n\nstatic void HUF_setNbBits(HUF_CElt* elt, size_t nbBits)\n{\n    assert(nbBits <= HUF_TABLELOG_ABSOLUTEMAX);\n    *elt = nbBits;\n}\n\nstatic void HUF_setValue(HUF_CElt* elt, size_t value)\n{\n    size_t const nbBits = HUF_getNbBits(*elt);\n    if (nbBits > 0) {\n        assert((value >> nbBits) == 0);\n        *elt |= ((HUF_CElt)value) << (sizeof(HUF_CElt) * 8 - nbBits);\n    }\n}',
        'HUF_CElt_accessors',
    );
    replaceOnce(
        '    HUF_compress_tables_t* const table = (HUF_compress_tables_t*)HUF_alignUpWorkspace(workSpace, &wkspSize, ZSTD_ALIGNOF(size_t));',
        '    HUF_compress_tables_t* const table = (HUF_compress_tables_t*)HUF_alignUpWorkspace(workSpace, &wkspSize, ZSTD_ALIGNOF(HUF_CElt));',
        'HUF_compress_internal_align',
    );
    replaceOnce(
        '#define HUF_BITS_IN_CONTAINER (sizeof(size_t) * 8)',
        '#define HUF_BITS_IN_CONTAINER (sizeof(BitContainerType) * 8)',
        'HUF_BITS_IN_CONTAINER',
    );
    replaceOnce(
        'typedef struct {\n    size_t bitContainer[2];\n    size_t bitPos[2];',
        'typedef struct {\n    BitContainerType bitContainer[2];\n    size_t bitPos[2];',
        'HUF_CStream_t',
    );
    replaceOnce(
        '    size_t const bitContainer = bitC->bitContainer[0] >> (HUF_BITS_IN_CONTAINER - nbBits);\n' +
        '    /* Mask bitPos to account for the bytes we consumed. */\n' +
        '    bitC->bitPos[0] &= 7;\n' +
        '    assert(nbBits > 0);\n' +
        '    assert(nbBits <= sizeof(bitC->bitContainer[0]) * 8);\n' +
        '    assert(bitC->ptr <= bitC->endPtr);\n' +
        '    MEM_writeLEST(bitC->ptr, bitContainer);',
        '    BitContainerType const bitContainer = bitC->bitContainer[0] >> (HUF_BITS_IN_CONTAINER - nbBits);\n' +
        '    /* Mask bitPos to account for the bytes we consumed. */\n' +
        '    bitC->bitPos[0] &= 7;\n' +
        '    assert(nbBits > 0);\n' +
        '    assert(nbBits <= sizeof(bitC->bitContainer[0]) * 8);\n' +
        '    assert(bitC->ptr <= bitC->endPtr);\n' +
        '#if defined(__wasm__)\n' +
        '    MEM_writeLE64(bitC->ptr, bitContainer);\n' +
        '#else\n' +
        '    MEM_writeLEST(bitC->ptr, bitContainer);\n' +
        '#endif',
        'HUF_flushBits',
    );
    replaceOnce(
        '    if (dstSize < HUF_tightCompressBound(srcSize, (size_t)tableLog) || tableLog > 11)\n' +
        '        HUF_compress1X_usingCTable_internal_body_loop(&bitC, ip, srcSize, ct, /* kUnroll */ MEM_32bits() ? 2 : 4, /* kFast */ 0, /* kLastFast */ 0);\n' +
        '    else {\n' +
        '        if (MEM_32bits()) {',
        '    if (dstSize < HUF_tightCompressBound(srcSize, (size_t)tableLog) || tableLog > 11)\n' +
        '        HUF_compress1X_usingCTable_internal_body_loop(&bitC, ip, srcSize, ct, /* kUnroll */ (sizeof(bitC.bitContainer[0]) == 4) ? 2 : 4, /* kFast */ 0, /* kLastFast */ 0);\n' +
        '    else {\n' +
        '        if (sizeof(bitC.bitContainer[0]) == 4) {',
        'HUF_compress1X_kUnroll',
    );

    // 6. huf_decompress.c: 64-bit fast 4X1/4X2 loops + unrolled X1/X2 fallback.
    replaceOnce(
        'static size_t HUF_initFastDStream(BYTE const* ip) {\n' +
        '    BYTE const lastByte = ip[7];\n' +
        '    size_t const bitsConsumed = lastByte ? 8 - ZSTD_highbit32(lastByte) : 0;\n' +
        '    size_t const value = MEM_readLEST(ip) | 1;\n' +
        '    assert(bitsConsumed <= 8);\n' +
        '    assert(sizeof(size_t) == 8);\n' +
        '    return value << bitsConsumed;\n' +
        '}',
        'static BitContainerType HUF_initFastDStream(BYTE const* ip) {\n' +
        '    BYTE const lastByte = ip[7];\n' +
        '    size_t const bitsConsumed = lastByte ? 8 - ZSTD_highbit32(lastByte) : 0;\n' +
        '#if defined(__wasm__)\n' +
        '    BitContainerType const value = MEM_readLE64(ip) | 1;\n' +
        '#else\n' +
        '    BitContainerType const value = MEM_readLEST(ip) | 1;\n' +
        '#endif\n' +
        '    assert(bitsConsumed <= 8);\n' +
        '    assert(sizeof(BitContainerType) == 8);\n' +
        '    return value << bitsConsumed;\n' +
        '}',
        'HUF_initFastDStream',
    );
    replaceOnce(
        '    if (!MEM_isLittleEndian() || MEM_32bits())\n        return 0;',
        '    if (!MEM_isLittleEndian() || (sizeof(BitContainerType) == 4))\n        return 0;',
        'HUF_DecompressFastArgs_init',
    );
    replaceOnce(
        '    /* Construct the BIT_DStream_t. */\n' +
        '    assert(sizeof(size_t) == 8);\n' +
        '    bit->bitContainer = MEM_readLEST(args->ip[stream]);\n' +
        '    bit->bitsConsumed = ZSTD_countTrailingZeros64(args->bits[stream]);\n' +
        '    bit->start = (const char*)args->ilowest;\n' +
        '    bit->limitPtr = bit->start + sizeof(size_t);',
        '    /* Construct the BIT_DStream_t. */\n' +
        '    assert(sizeof(bit->bitContainer) == 8);\n' +
        '#if defined(__wasm__)\n' +
        '    bit->bitContainer = MEM_readLE64(args->ip[stream]);\n' +
        '#else\n' +
        '    bit->bitContainer = MEM_readLEST(args->ip[stream]);\n' +
        '#endif\n' +
        '    bit->bitsConsumed = ZSTD_countTrailingZeros64(args->bits[stream]);\n' +
        '    bit->start = (const char*)args->ilowest;\n' +
        '    bit->limitPtr = bit->start + sizeof(bit->bitContainer);',
        'HUF_initRemainingDStream',
    );
    replaceOnce(
        '    assert(MEM_isLittleEndian());\n    assert(!MEM_32bits());\n\n    for (;;) {\n        BYTE* olimit;\n        int stream;\n\n        /* Assert loop preconditions */\n#ifndef NDEBUG\n        for (stream = 0; stream < 4; ++stream) {\n            assert(op[stream] <= (stream == 3 ? oend : op[stream + 1]));',
        '    assert(MEM_isLittleEndian());\n    assert(sizeof(BitContainerType) == 8);\n\n    for (;;) {\n        BYTE* olimit;\n        int stream;\n\n        /* Assert loop preconditions */\n#ifndef NDEBUG\n        for (stream = 0; stream < 4; ++stream) {\n            assert(op[stream] <= (stream == 3 ? oend : op[stream + 1]));',
        'HUF_decompress4X1_fast_c_loop_assert',
    );
    replaceOnce(
        '    assert(MEM_isLittleEndian());\n    assert(!MEM_32bits());\n\n    for (;;) {\n        BYTE* olimit;\n        int stream;\n\n        /* Assert loop preconditions */\n#ifndef NDEBUG\n        for (stream = 0; stream < 4; ++stream) {\n            assert(op[stream] <= oend[stream]);',
        '    assert(MEM_isLittleEndian());\n    assert(sizeof(BitContainerType) == 8);\n\n    for (;;) {\n        BYTE* olimit;\n        int stream;\n\n        /* Assert loop preconditions */\n#ifndef NDEBUG\n        for (stream = 0; stream < 4; ++stream) {\n            assert(op[stream] <= oend[stream]);',
        'HUF_decompress4X2_fast_c_loop_assert',
    );
    replaceOnce(
        '#define HUF_DECODE_SYMBOLX1_1(ptr, DStreamPtr)      \\\n' +
        '    do {                                            \\\n' +
        '        if (MEM_64bits() || (HUF_TABLELOG_MAX<=12)) \\\n' +
        '            HUF_DECODE_SYMBOLX1_0(ptr, DStreamPtr); \\\n' +
        '    } while (0)\n' +
        '\n' +
        '#define HUF_DECODE_SYMBOLX1_2(ptr, DStreamPtr)      \\\n' +
        '    do {                                            \\\n' +
        '        if (MEM_64bits())                           \\\n' +
        '            HUF_DECODE_SYMBOLX1_0(ptr, DStreamPtr); \\\n' +
        '    } while (0)',
        '#define HUF_DECODE_SYMBOLX1_1(ptr, DStreamPtr)      \\\n' +
        '    do {                                            \\\n' +
        '        if ((sizeof(BitContainerType) == 8) || (HUF_TABLELOG_MAX<=12)) \\\n' +
        '            HUF_DECODE_SYMBOLX1_0(ptr, DStreamPtr); \\\n' +
        '    } while (0)\n' +
        '\n' +
        '#define HUF_DECODE_SYMBOLX1_2(ptr, DStreamPtr)      \\\n' +
        '    do {                                            \\\n' +
        '        if (sizeof(BitContainerType) == 8)          \\\n' +
        '            HUF_DECODE_SYMBOLX1_0(ptr, DStreamPtr); \\\n' +
        '    } while (0)',
        'HUF_DECODE_SYMBOLX1_macros',
    );
    replaceOnce(
        '    /* [0-3] symbols remaining */\n    if (MEM_32bits())\n        while ((BIT_reloadDStream(bitDPtr) == BIT_DStream_unfinished) & (p < pEnd))',
        '    /* [0-3] symbols remaining */\n    if (sizeof(BitContainerType) == 4)\n        while ((BIT_reloadDStream(bitDPtr) == BIT_DStream_unfinished) & (p < pEnd))',
        'HUF_decodeStreamX1_rem',
    );
    replaceOnce(
        '#define HUF_DECODE_SYMBOLX2_1(ptr, DStreamPtr)                     \\\n' +
        '    do {                                                           \\\n' +
        '        if (MEM_64bits() || (HUF_TABLELOG_MAX<=12))                \\\n' +
        '            ptr += HUF_decodeSymbolX2(ptr, DStreamPtr, dt, dtLog); \\\n' +
        '    } while (0)\n' +
        '\n' +
        '#define HUF_DECODE_SYMBOLX2_2(ptr, DStreamPtr)                     \\\n' +
        '    do {                                                           \\\n' +
        '        if (MEM_64bits())                                          \\\n' +
        '            ptr += HUF_decodeSymbolX2(ptr, DStreamPtr, dt, dtLog); \\\n' +
        '    } while (0)',
        '#define HUF_DECODE_SYMBOLX2_1(ptr, DStreamPtr)                     \\\n' +
        '    do {                                                           \\\n' +
        '        if ((sizeof(BitContainerType) == 8) || (HUF_TABLELOG_MAX<=12)) \\\n' +
        '            ptr += HUF_decodeSymbolX2(ptr, DStreamPtr, dt, dtLog); \\\n' +
        '    } while (0)\n' +
        '\n' +
        '#define HUF_DECODE_SYMBOLX2_2(ptr, DStreamPtr)                     \\\n' +
        '    do {                                                           \\\n' +
        '        if (sizeof(BitContainerType) == 8)                         \\\n' +
        '            ptr += HUF_decodeSymbolX2(ptr, DStreamPtr, dt, dtLog); \\\n' +
        '    } while (0)',
        'HUF_DECODE_SYMBOLX2_macros',
    );
    replaceOnce(
        '        if (dtLog <= 11 && MEM_64bits()) {',
        '        if (dtLog <= 11 && (sizeof(BitContainerType) == 8)) {',
        'HUF_decodeStreamX2_dtLog',
    );

    // Keep the common word comparison inline and share the remaining
    // match logic across compressors. The first scalar mismatch upstream
    // assumes pIn == pStart, which no longer holds after a matched word.
    replaceOnce(
        'MEM_STATIC size_t ZSTD_count(const BYTE* pIn, const BYTE* pMatch, const BYTE* const pInLimit)\n{\n    const BYTE* const pStart = pIn;\n    const BYTE* const pInLoopLimit = pInLimit - (sizeof(size_t)-1);\n',
        '#if defined(__wasm__)\n' +
        'FORCE_NOINLINE size_t ZSTD_countRest(const BYTE* pIn, const BYTE* pMatch, const BYTE* const pInLimit)\n' +
        '{\n' +
        '    const BYTE* const pStart = pIn;\n' +
        '    while (pIn < pInLimit && *pIn == *pMatch) {\n' +
        '        ++pIn;\n' +
        '        ++pMatch;\n' +
        '    }\n' +
        '    return (size_t)(pIn - pStart);\n' +
        '}\n' +
        '#endif\n' +
        'MEM_STATIC size_t ZSTD_count(const BYTE* pIn, const BYTE* pMatch, const BYTE* const pInLimit)\n' +
        '{\n' +
        '    const BYTE* const pStart = pIn;\n' +
        '#if defined(__wasm__)\n' +
        '    while (pInLimit - pIn >= 8) {\n' +
        '        const U64 diff = MEM_read64(pMatch) ^ MEM_read64(pIn);\n' +
        '        if (diff != 0u) {\n' +
        '            return (size_t)(pIn - pStart) + (ZSTD_countTrailingZeros64(diff) >> 3);\n' +
        '        }\n' +
        '        pIn += 8;\n' +
        '        pMatch += 8;\n' +
        '    }\n' +
        '    return (size_t)(pIn - pStart) + ZSTD_countRest(pIn, pMatch, pInLimit);\n' +
        '#endif\n' +
        '    const BYTE* const pInLoopLimit = pInLimit - (sizeof(size_t)-1);\n',
        'ZSTD_count',
    );

    replaceOnce(
        'FORCE_INLINE_TEMPLATE ZSTD_VecMask\nZSTD_row_getMatchMask(const BYTE* const tagRow, const BYTE tag, const U32 headGrouped, const U32 rowEntries)\n{\n    const BYTE* const src = tagRow;\n    assert((rowEntries == 16) || (rowEntries == 32) || rowEntries == 64);\n    assert(rowEntries <= ZSTD_ROW_HASH_MAX_ENTRIES);\n    assert(ZSTD_row_matchMaskGroupWidth(rowEntries) * rowEntries <= sizeof(ZSTD_VecMask) * 8);\n\n#if defined(ZSTD_ARCH_X86_SSE2)\n\n    return ZSTD_row_getSSEMask(rowEntries / 16, src, tag, headGrouped);',
        '#if defined(__wasm_simd128__)\n' +
        'FORCE_INLINE_TEMPLATE ZSTD_VecMask\n' +
        'ZSTD_row_getWasmSimdMask(int nbChunks, const BYTE* const src, const BYTE tag, const U32 head)\n' +
        '{\n' +
        '    const v128_t cmp = wasm_i8x16_splat((int8_t)tag);\n' +
        '    v128_t eq0, eq1, eq2, eq3;\n' +
        '    assert(nbChunks == 1 || nbChunks == 2 || nbChunks == 4);\n' +
        '    eq0 = wasm_i8x16_eq(wasm_v128_load(src), cmp);\n' +
        '    if (nbChunks == 1) {\n' +
        '        if (!wasm_v128_any_true(eq0)) return 0;\n' +
        '        return ZSTD_rotateRight_U16((U16)(U32)wasm_i8x16_bitmask(eq0), head);\n' +
        '    }\n' +
        '    eq1 = wasm_i8x16_eq(wasm_v128_load(src + 16), cmp);\n' +
        '    if (nbChunks == 2) {\n' +
        '        if (!wasm_v128_any_true(wasm_v128_or(eq0, eq1))) return 0;\n' +
        '        return ZSTD_rotateRight_U32(((U32)wasm_i8x16_bitmask(eq1) << 16) | (U32)wasm_i8x16_bitmask(eq0), head);\n' +
        '    }\n' +
        '    assert(nbChunks == 4);\n' +
        '    eq2 = wasm_i8x16_eq(wasm_v128_load(src + 32), cmp);\n' +
        '    eq3 = wasm_i8x16_eq(wasm_v128_load(src + 48), cmp);\n' +
        '    if (!wasm_v128_any_true(wasm_v128_or(wasm_v128_or(eq0, eq1), wasm_v128_or(eq2, eq3)))) return 0;\n' +
        '    return ZSTD_rotateRight_U64(((U64)(U32)wasm_i8x16_bitmask(eq3) << 48) | ((U64)(U32)wasm_i8x16_bitmask(eq2) << 32) | ((U64)(U32)wasm_i8x16_bitmask(eq1) << 16) | (U64)(U32)wasm_i8x16_bitmask(eq0), head);\n' +
        '}\n' +
        '#endif\n\n' +
        'FORCE_INLINE_TEMPLATE ZSTD_VecMask\n' +
        'ZSTD_row_getMatchMask(const BYTE* const tagRow, const BYTE tag, const U32 headGrouped, const U32 rowEntries)\n' +
        '{\n' +
        '    const BYTE* const src = tagRow;\n' +
        '    assert((rowEntries == 16) || (rowEntries == 32) || rowEntries == 64);\n' +
        '    assert(rowEntries <= ZSTD_ROW_HASH_MAX_ENTRIES);\n' +
        '    assert(ZSTD_row_matchMaskGroupWidth(rowEntries) * rowEntries <= sizeof(ZSTD_VecMask) * 8);\n\n' +
        '#if defined(ZSTD_ARCH_X86_SSE2)\n\n' +
        '    return ZSTD_row_getSSEMask(rowEntries / 16, src, tag, headGrouped);\n\n' +
        '#elif defined(__wasm_simd128__)\n\n' +
        '    return ZSTD_row_getWasmSimdMask(rowEntries / 16, src, tag, headGrouped);',
        'ZSTD_row_getMatchMask',
    );

    fs.writeFileSync(filePath, source, 'utf8');
}
