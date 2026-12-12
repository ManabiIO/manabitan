/*
 * Copyright (C) 2026  Yomitan Authors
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

/** @typedef {{type: 'zip', file: File}|{type: 'mdx', mdxFile: File, mddFiles: File[]}} DictionaryImportSource */

/**
 * Browser directory selections and entry drops use '/' between components.
 * A backslash within a POSIX filename or folder is a literal character.
 * Continue accepting Windows paths when the filename follows a backslash.
 * @param {File} file
 * @param {string|undefined} dropPath
 * @returns {string}
 */
function getFilePath(file, dropPath) {
    const path = dropPath || file.webkitRelativePath || file.name;
    return path === file.name || path.endsWith(`/${file.name}`) ? normalizeBasename(path) : normalizeMdictImportPath(path);
}

/**
 * Match basenames case-insensitively without merging distinct directories.
 * @param {string} path
 * @returns {string}
 */
export function normalizeMdictImportPath(path) {
    // File names and relative paths are identities, not user-entered text.
    return normalizeBasename(path.replaceAll('\\', '/'));
}

/**
 * @param {string} path
 * @returns {string}
 */
function normalizeBasename(path) {
    const split = path.lastIndexOf('/') + 1;
    // Lowercasing Greek sigma depends on the following letters. A numeric
    // volume suffix can change that context even with an identical stem.
    const basename = path.slice(split).toLowerCase().replaceAll('ς', 'σ');
    return path.slice(0, split) + basename;
}

/**
 * Exact dictionary stems take precedence over multipart suffixes. A numeric
 * suffix is a volume number only when the corresponding base MDX exists.
 * @param {string} fileName
 * @param {ReadonlySet<string>} mdxKeys Normalized paths without the .mdx extension.
 * @returns {string|null}
 */
export function resolveMddImportKey(fileName, mdxKeys) {
    return resolveNormalizedMddKey(normalizeMdictImportPath(fileName), mdxKeys);
}

/**
 * @param {string} path
 * @param {ReadonlySet<string>} mdxKeys
 * @returns {string|null}
 */
function resolveNormalizedMddKey(path, mdxKeys) {
    if (!path.endsWith('.mdd')) { return null; }
    const stem = path.slice(0, -4);
    if (mdxKeys.has(stem)) { return stem; }
    const match = /^(.*)\.([0-9]+)$/su.exec(stem);
    return match !== null && mdxKeys.has(match[1]) ? match[1] : null;
}

/**
 * Compare arbitrary-length volume numbers without Number precision loss.
 * The unnumbered MDD precedes numbered volumes, including volume zero.
 * @param {string} nameA
 * @param {string} nameB
 * @param {string} mdxKey
 * @returns {number}
 */
export function compareMddImportPaths(nameA, nameB, mdxKey) {
    return compareNormalizedMddPaths(normalizeMdictImportPath(nameA), normalizeMdictImportPath(nameB), mdxKey);
}

/**
 * @param {string} a
 * @param {string} b
 * @param {string} mdxKey
 * @returns {number}
 */
function compareNormalizedMddPaths(a, b, mdxKey) {
    if (a === b) { return 0; }
    if (a === `${mdxKey}.mdd`) { return -1; }
    if (b === `${mdxKey}.mdd`) { return 1; }
    const numberA = a.slice(mdxKey.length + 1, -4).replace(/^0+/u, '') || '0';
    const numberB = b.slice(mdxKey.length + 1, -4).replace(/^0+/u, '') || '0';
    if (numberA.length !== numberB.length) { return numberA.length - numberB.length; }
    if (numberA !== numberB) { return numberA < numberB ? -1 : 1; }
    return a < b ? -1 : 1;
}

/**
 * Group the complete selection before assigning MDD files. The function is
 * deterministic, does not read file bytes, and never mutates the input array.
 * Invalid/ambiguous groups are omitted; unrelated valid sources remain usable.
 * @param {File[]} files
 * @param {ReadonlyMap<File, string>} [dropPaths]
 * @returns {{sources: DictionaryImportSource[], errors: Error[]}}
 */
export function createMdictImportSources(files, dropPaths) {
    const selection = files.map((file) => ({file, path: getFilePath(file, dropPaths?.get(file))}));
    /** @type {Map<string, {file: File, firstIndex: number, resources: Map<string, File>, invalid: boolean}>} */
    const groups = new Map();
    /** @type {Array<{firstIndex: number, source: DictionaryImportSource}>} */
    const pending = [];
    /** @type {Error[]} */
    const errors = [];
    // Index MDX paths first so file-picker/drop order cannot affect pairing.
    for (const [index, {file, path}] of selection.entries()) {
        if (path.endsWith('.zip')) {
            pending.push({firstIndex: index, source: {type: 'zip', file}});
        } else if (path.endsWith('.mdx')) {
            const key = path.slice(0, -4);
            const group = groups.get(key);
            if (typeof group !== 'undefined') {
                if (!group.invalid) {
                    errors.push(new Error(`Multiple MDX files matched the same dictionary group: ${file.name}. Import each dictionary separately; no files in this group were imported.`));
                }
                group.invalid = true;
            } else {
                groups.set(key, {file, firstIndex: index, resources: new Map(), invalid: false});
            }
        } else if (!path.endsWith('.mdd')) {
            errors.push(new Error(`Unsupported dictionary file: ${file.name}. Select a Yomitan .zip archive or an .mdx file with its optional matching .mdd files.`));
        }
    }
    const mdxKeys = new Set(groups.keys());
    for (const [index, {file, path}] of selection.entries()) {
        if (!path.endsWith('.mdd')) { continue; }
        const key = resolveNormalizedMddKey(path, mdxKeys);
        if (key === null) {
            errors.push(new Error(`Found MDD resources without a matching MDX file: ${file.name}. Select the matching .mdx and all its .mdd files together, using the original filenames and folder. An .mdd file cannot be imported on its own.`));
            continue;
        }
        const group = groups.get(key);
        if (typeof group === 'undefined' || group.invalid) { continue; }
        if (group.resources.has(path)) {
            group.invalid = true;
            errors.push(new Error(`Duplicate MDD resource path: ${file.name}. Select only one copy of each resource file; no files in this dictionary group were imported.`));
            continue;
        }
        group.resources.set(path, file);
        group.firstIndex = Math.min(group.firstIndex, index);
    }
    for (const [key, group] of groups) {
        if (group.invalid) { continue; }
        const mddFiles = [...group.resources]
            .sort(([a], [b]) => compareNormalizedMddPaths(a, b, key))
            .map(([, file]) => file);
        pending.push({firstIndex: group.firstIndex, source: {type: 'mdx', mdxFile: group.file, mddFiles}});
    }
    pending.sort((a, b) => a.firstIndex - b.firstIndex);
    return {sources: pending.map(({source}) => source), errors};
}
