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

/** @type {Promise<WebAssembly.Module>|null} */
let modulePromise = null;

/** @returns {Promise<WebAssembly.Module>} */
export function compileCanonicalScanModule() {
    if (modulePromise === null) {
        modulePromise = (async () => {
            const response = await fetch(new URL('../../lib/term-content-canonical-scan-v1.wasm', import.meta.url));
            if (!response.ok) {
                throw new Error(`Failed to load canonical scan WASM: ${response.status}`);
            }
            return await WebAssembly.compile(await response.arrayBuffer());
        })().catch((error) => {
            modulePromise = null;
            throw error;
        });
    }
    return modulePromise;
}
