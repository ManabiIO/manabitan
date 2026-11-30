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

/** @type {WeakMap<Uint8Array, {release: () => void}>} */
const activeBorrowedContent = new WeakMap();

/**
 * The ordered parser sink is the only producer of this private witness. The
 * exact source view is immutable until its fresh release callback is consumed.
 * A caller-supplied callback or another view of the same buffer is not proof.
 * @param {Uint8Array|undefined} source
 * @param {unknown} release
 * @returns {() => void} Revokes this registration without affecting a later one.
 */
export function registerBorrowedTermContent(source, release) {
    if (
        !(source instanceof Uint8Array) || source.byteLength === 0 ||
        typeof SharedArrayBuffer !== 'function' || !(source.buffer instanceof SharedArrayBuffer) ||
        typeof release !== 'function'
    ) { return () => {}; }
    const witness = {release: /** @type {() => void} */ (release)};
    activeBorrowedContent.set(source, witness);
    return () => {
        if (activeBorrowedContent.get(source) === witness) {
            activeBorrowedContent.delete(source);
        }
    };
}

/**
 * Checks eligibility without claiming the witness or releasing parser memory.
 * @param {Uint8Array|undefined} source
 * @param {unknown} release
 * @returns {boolean}
 */
export function peekBorrowedTermContent(source, release) {
    return (
        source instanceof Uint8Array && typeof release === 'function' &&
        activeBorrowedContent.get(source)?.release === release
    );
}

/**
 * Claims one optimization witness while leaving the existing parser lease
 * active. Its owner must still call the original release at the same barrier.
 * @param {Uint8Array|undefined} source
 * @param {unknown} release
 * @returns {boolean}
 */
export function takeBorrowedTermContent(source, release) {
    if (!peekBorrowedTermContent(source, release)) { return false; }
    return activeBorrowedContent.delete(/** @type {Uint8Array} */ (source));
}
