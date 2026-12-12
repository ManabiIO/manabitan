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
 * @param {string} value
 * @param {number} startIndex
 * @param {boolean} [allowContinuation] Quoted strings can continue across escaped line breaks.
 * @returns {{value: string, endIndex: number}|null}
 */
export function readCssEscape(value, startIndex, allowContinuation = false) {
    let index = startIndex + 1;
    if (index >= value.length) { return null; }
    const character = value[index];
    if (/[\n\r\f]/u.test(character)) {
        if (!allowContinuation) { return null; }
        return {value: '', endIndex: index + (character === '\r' && value[index + 1] === '\n' ? 2 : 1)};
    }
    // CSS hexadecimal escapes have at most six digits; never copy the entire
    // stylesheet tail for each escape in an imported dictionary stylesheet.
    const hex = /^[0-9a-f]{1,6}/iu.exec(value.slice(index, index + 6));
    if (hex === null) { return {value: character, endIndex: index + 1}; }
    const codePoint = Number.parseInt(hex[0], 16);
    index += hex[0].length;
    if (/[\t\n\f\r ]/u.test(value[index] ?? '')) {
        index += value[index] === '\r' && value[index + 1] === '\n' ? 2 : 1;
    }
    return {
        value: String.fromCodePoint(
            codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff) ? 0xfffd : codePoint,
        ),
        endIndex: index,
    };
}

/**
 * @param {string} css
 * @param {number} index
 * @returns {number}
 */
function skipCssTrivia(css, index) {
    while (index < css.length) {
        if (/[\t\n\f\r ]/u.test(css[index])) {
            ++index;
        } else if (css.startsWith('/*', index)) {
            const end = css.indexOf('*/', index + 2);
            index = end < 0 ? css.length : end + 2;
        } else {
            break;
        }
    }
    return index;
}

/**
 * @param {string} value
 * @param {number} startIndex Position after the opening parenthesis or at a quoted candidate.
 * @param {boolean} [imageSetString] The quoted filename itself is a complete image-set candidate.
 * @returns {{path: string, endIndex: number}|null}
 */
function readCssUrl(value, startIndex, imageSetString = false) {
    let index = startIndex;
    while (index < value.length && /[\t\n\f\r ]/u.test(value[index])) { index += 1; }
    const quote = value[index] === '"' || value[index] === "'" ? value[index++] : '';
    let path = '';
    while (index < value.length) {
        const character = value[index];
        if (quote.length > 0) {
            if (character === quote) {
                index += 1;
                if (imageSetString) { return {path, endIndex: index}; }
                index = skipCssTrivia(value, index);
                return value[index] === ')' ? {path, endIndex: index + 1} : null;
            }
            if (/[\n\r\f]/u.test(character)) { return null; }
        } else {
            if (character === ')') { return {path, endIndex: index + 1}; }
            if (/[\t\n\f\r ]/u.test(character)) {
                while (index < value.length && /[\t\n\f\r ]/u.test(value[index])) { index += 1; }
                return value[index] === ')' ? {path, endIndex: index + 1} : null;
            }
            const codePoint = character.charCodeAt(0);
            if (
                character === '"' || character === "'" || character === '(' ||
                codePoint <= 8 || codePoint === 11 || (codePoint >= 14 && codePoint <= 31) || codePoint === 127
            ) { return null; }
        }
        if (character === '\\') {
            const escape = readCssEscape(value, index, quote.length > 0);
            if (escape === null) { return null; }
            path += escape.value;
            index = escape.endIndex;
        } else {
            path += character;
            index += 1;
        }
    }
    return null;
}

/**
 * Discover url() and image-set() filenames without rewriting other strings,
 * comments, type descriptors or identifier suffixes.
 * @param {string} css
 * @returns {Array<{path: string, startIndex: number, endIndex: number}>}
 */
export function getCssUrlTokens(css) {
    const tokens = [];
    // Each open parenthesis records whether its direct children are image choices.
    /** @type {boolean[]} */
    const imageSets = [];
    let optionStart = false;
    for (let index = 0; index < css.length;) {
        index = skipCssTrivia(css, index);
        if (index === css.length) { break; }
        const character = css[index];
        const candidate = optionStart;
        optionStart = false;
        if (character === '"' || character === "'") {
            if (candidate) {
                const token = readCssUrl(css, index, true);
                if (token !== null) {
                    tokens.push({...token, startIndex: index});
                    index = token.endIndex;
                    continue;
                }
            }
            const quote = character;
            index += 1;
            while (index < css.length) {
                if (css[index] === '\\') {
                    index = readCssEscape(css, index, true)?.endIndex ?? css.length;
                } else if (css[index++] === quote) {
                    break;
                }
            }
            continue;
        }
        if (character === ')' || character === ',') {
            if (character === ')') {
                imageSets.pop();
            } else {
                optionStart = imageSets.at(-1) === true;
            }
            ++index;
            continue;
        }

        // Read a whole identifier, so escaped names work and suffixes such
        // as other-image-set or myurl never count as image functions.
        const startIndex = index;
        let segmentStart = index;
        let name = '';
        while (index < css.length) {
            if (css[index] === '\\') {
                const escape = readCssEscape(css, index);
                if (escape === null) { break; }
                name += css.slice(segmentStart, index) + escape.value;
                index = escape.endIndex;
                segmentStart = index;
            } else if (/[A-Za-z0-9_-]/u.test(css[index]) || css.charCodeAt(index) >= 0x80) {
                ++index;
            } else {
                break;
            }
        }
        if (css[index] !== '(') {
            if (startIndex === index) { ++index; }
            continue;
        }
        name = (name + css.slice(segmentStart, index)).toLowerCase();
        ++index;
        if (name !== 'url') {
            optionStart = name === 'image-set' || name === '-webkit-image-set';
            imageSets.push(optionStart);
            continue;
        }
        const token = readCssUrl(css, index);
        if (token !== null) {
            tokens.push({...token, startIndex});
            index = token.endIndex;
            continue;
        }
        // Do not discover another function inside a malformed URL token.
        while (index < css.length) {
            if (css[index] === '\\') {
                index = readCssEscape(css, index, true)?.endIndex ?? css.length;
            } else if (css[index++] === ')') {
                break;
            }
        }
    }
    return tokens;
}
