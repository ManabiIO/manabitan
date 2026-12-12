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

/**
 * Decode MDict filenames and link targets without losing literal percent bytes.
 * @param {string} path
 * @param {boolean} [preserveEncodedSeparators]
 * @returns {string}
 */
export function decodePercentEncodedPathSegments(path, preserveEncodedSeparators = false) {
    const decodedParts = [];
    for (const part of path.split('/')) {
        const encodedPart = preserveEncodedSeparators ?
            part.replace(/%(?:2f|5c)/giu, (match) => `%25${match.slice(1)}`) :
            part;
        try {
            // A literal percent sign should not prevent decoding a valid
            // escaped space or Unicode character in the same filename.
            decodedParts.push(decodeURIComponent(encodedPart.replace(/%(?![\da-f]{2})/giu, '%25')));
        } catch (_error) {
            // An invalid UTF-8 byte can be part of the literal key. Recover
            // each complete encoded character independently, exactly once.
            decodedParts.push(encodedPart.replace(/%(?:[0-7][\da-f]|[cd][\da-f]%[89ab][\da-f]|e[\da-f](?:%[89ab][\da-f]){2}|f[0-4](?:%[89ab][\da-f]){3})/giu, (sequence) => {
                try {
                    return decodeURIComponent(sequence);
                } catch {
                    return sequence;
                }
            }));
        }
    }
    return decodedParts.join('/');
}
