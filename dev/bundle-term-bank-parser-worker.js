/*
 * Copyright (C) 2026  Manabitan authors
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

import {equal} from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {build} from 'esbuild';

export const TERM_BANK_PARSER_WORKER_FILE = 'js/dictionary/term-bank-wasm-parser-worker.js';

export const SOURCE_ZIP_MEDIA_WORKER_FILE = 'js/dictionary/source-zip-media-preparation-worker.js';

export const SOURCE_ZIP_MEDIA_SLICE_WORKER_FILE = 'js/dictionary/source-zip-media-slice-worker.js';

/**
 * Generates the packaged worker at its original URL. The unpacked source
 * target continues to load the same worker's source modules directly.
 * @param {string} extensionDirectory
 * @returns {Promise<Uint8Array>}
 */
export async function bundleTermBankParserWorker(extensionDirectory) {
    return await bundleWorker(extensionDirectory, TERM_BANK_PARSER_WORKER_FILE, '.term-bank-parser-worker.js');
}

/**
 * Generates the packaged media preparation worker at its original URL.
 * @param {string} extensionDirectory
 * @returns {Promise<Uint8Array>}
 */
export async function bundleSourceZipMediaWorker(extensionDirectory) {
    return await bundleWorker(extensionDirectory, SOURCE_ZIP_MEDIA_WORKER_FILE, '.source-zip-media-worker.js');
}

/**
 * Generates the packaged lightweight media slice worker.
 * @param {string} extensionDirectory
 * @returns {Promise<Uint8Array>}
 */
export async function bundleSourceZipMediaSliceWorker(extensionDirectory) {
    return await bundleWorker(extensionDirectory, SOURCE_ZIP_MEDIA_SLICE_WORKER_FILE, '.source-zip-media-slice-worker.js');
}

/**
 * @param {string} extensionDirectory
 * @param {string} entryPoint
 * @param {string} outputName
 * @returns {Promise<Uint8Array>}
 */
async function bundleWorker(extensionDirectory, entryPoint, outputName) {
    const result = await build({
        absWorkingDir: extensionDirectory,
        entryPoints: [entryPoint],
        outfile: join(extensionDirectory, '..', 'builds', outputName),
        bundle: true,
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        write: false,
        metafile: true,
        legalComments: 'inline',
    });
    equal(result.outputFiles.length, 1);
    equal(Object.values(result.metafile.outputs)[0].imports.length, 0);

    // The project source notices are plain block comments, so esbuild does
    // not recognize them as legal comments by default.
    const notices = new Set();
    for (const name of Object.keys(result.metafile.inputs).sort()) {
        const source = await readFile(join(extensionDirectory, name), 'utf8');
        const notice = /^\s*(\/\*[\s\S]*?\*\/)/.exec(source)?.[1];
        if (notice?.includes('Copyright')) { notices.add(notice); }
    }
    return Buffer.from([...notices, result.outputFiles[0].text].join('\n\n'));
}
